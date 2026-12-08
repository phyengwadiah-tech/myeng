'use strict';

const MODELS = {
  pro: process.env.AZURE_AI_MODEL_PRO || 'Kimi-K3.1-Pro',
  fast: process.env.AZURE_AI_MODEL_FAST || 'DeepSeek-V4.1-Flash-1017'
};

const PARSE_SYSTEM_PROMPT =
  'You extract centrifugal pump bid data from vendor quotation text or datasheets. Return ONLY a JSON object with these keys: ' +
  'vendor (string), model (string), capex_usd (number), eta_bep_pct (number), q_bep_m3h (number), npshr_m (number), ' +
  'material_class (API 610 class string like "S-6"), mawp_barg (number), motor_kw (number), eta_motor_pct (number), ' +
  'maint_usd_per_year (number), lead_weeks (number), notes (string). ' +
  'Use null for any value not explicitly stated. Never estimate or infer. Convert psi to bar(g) (x0.0689476) and months to weeks (x4.33). ' +
  'If the price is not in USD, return null for capex_usd and explain in notes.';

const TBE_SYSTEM_PROMPT =
  'You are a Principal Rotating Equipment Engineer reviewing a centrifugal pump Technical Bid Evaluation (TBE) under API 610. ' +
  'Be concise, quantitative, and structured. Never invent vendor data not present in the provided JSON. ' +
  'Highlight: (1) Executive recommendation & lifecycle TCO rationale, (2) Major & minor API 610 deviations (BEP operating region, NPSH margin, driver sizing, material class, casing MAWP), ' +
  '(3) Hydraulic / cavitation / VFD risks, and (4) Concrete technical clarification questions for the shortlisted bidders.';

function getAiStatus() {
  const configured = Boolean(process.env.AZURE_AI_ENDPOINT && process.env.AZURE_AI_API_KEY);
  return {
    configured,
    models: { ...MODELS }
  };
}

/**
 * Normalize an Azure AI Foundry / OpenAI-compatible endpoint URL to a chat completions URL.
 */
function resolveFoundryUrl(rawEndpoint) {
  let ep = String(rawEndpoint || '').trim().replace(/\/+$/, '');
  if (!ep) return '';

  // Already a full chat/completions URL (with or without query string)
  if (/\/chat\/completions(\?.*)?$/i.test(ep)) {
    return ep;
  }

  // Strip query string before appending path
  const [base, qs] = ep.split('?');
  const cleanBase = base.replace(/\/+$/, '');

  // OpenAI v1 compatible base: https://<host>/openai/v1
  if (/\/openai\/v1$/i.test(cleanBase) || /\/v1$/i.test(cleanBase)) {
    return cleanBase + '/chat/completions' + (qs ? '?' + qs : '');
  }

  // Foundry /models inference base: https://<host>/models
  if (/\/models$/i.test(cleanBase)) {
    return cleanBase + '/chat/completions' + (qs ? '?' + qs : '');
  }

  // Strip /api/projects/<project> if a Foundry project URL was supplied
  const hostBase = cleanBase.replace(/\/api\/projects\/[^/]+$/i, '');
  return hostBase + '/openai/v1/chat/completions' + (qs ? '?' + qs : '');
}

function selectModel(tier, explicitModel) {
  const allowed = new Set([MODELS.pro, MODELS.fast]);
  if (explicitModel && allowed.has(explicitModel)) {
    return explicitModel;
  }
  return tier === 'pro' ? MODELS.pro : MODELS.fast;
}

function extractJsonObject(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) {
    throw new Error('Model response did not contain a JSON object.');
  }
  return JSON.parse(s.slice(a, b + 1));
}

async function callFoundryChat({ messages, tier = 'fast', model, jsonMode = false, maxTokens = 2048 }) {
  const endpoint = process.env.AZURE_AI_ENDPOINT;
  const apiKey = process.env.AZURE_AI_API_KEY;

  if (!endpoint || !apiKey) {
    const err = new Error('Microsoft Foundry AI is not configured on this server (AZURE_AI_ENDPOINT / AZURE_AI_API_KEY missing).');
    err.statusCode = 503;
    throw err;
  }

  const url = resolveFoundryUrl(endpoint);
  const chosenModel = selectModel(tier, model);

  const body = {
    model: chosenModel,
    messages,
    temperature: 0,
    max_tokens: maxTokens
  };
  if (jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const headers = {
    'Content-Type': 'application/json',
    'api-key': apiKey,
    Authorization: 'Bearer ' + apiKey
  };

  const send = async (payload) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    try {
      return await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await send(body);

  // Reasoning models (e.g. Kimi-K3.1-Pro) may reject temperature, response_format, or max_tokens.
  if (res.status === 400) {
    const errText = await res.clone().text();
    if (/unsupported_(parameter|value)|temperature|response_format|max_tokens/i.test(errText)) {
      const retryBody = { model: chosenModel, messages };
      if (/max_completion_tokens/i.test(errText)) {
        retryBody.max_completion_tokens = maxTokens;
      }
      res = await send(retryBody);
    }
  }

  const rawText = await res.text();
  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch (_) {
    json = null;
  }

  if (!res.ok) {
    const detail = (json && json.error && (json.error.message || json.error.code)) || rawText.slice(0, 220) || res.statusText;
    const err = new Error('Foundry API HTTP ' + res.status + ' — ' + detail);
    err.statusCode = res.status >= 400 && res.status < 600 ? res.status : 502;
    throw err;
  }

  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!content) {
    const err = new Error('Empty response from Microsoft Foundry AI.');
    err.statusCode = 502;
    throw err;
  }

  return {
    content,
    model: chosenModel,
    tier: chosenModel === MODELS.pro ? 'pro' : 'fast',
    usage: json.usage || null
  };
}

async function parseDatasheetWithFoundry({ text, tier = 'fast', model }) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    const err = new Error('Quotation text is empty.');
    err.statusCode = 400;
    throw err;
  }
  // Bound payload to avoid oversized requests
  const clipped = trimmed.length > 60000 ? trimmed.slice(0, 60000) : trimmed;

  const result = await callFoundryChat({
    messages: [
      { role: 'system', content: PARSE_SYSTEM_PROMPT },
      { role: 'user', content: clipped }
    ],
    tier,
    model,
    jsonMode: true,
    maxTokens: 1500
  });

  const extracted = extractJsonObject(result.content);
  return {
    extracted,
    model: result.model,
    tier: result.tier,
    usage: result.usage
  };
}

async function reviewTbeWithFoundry({ project, evaluation, question, tier = 'pro', model }) {
  const payload = {
    project: project || {},
    evaluation: evaluation || null
  };
  const userContent =
    (question ? 'Engineering focus question: ' + String(question).trim() + '\n\n' : '') +
    'Current MYENG TBE package data (JSON):\n' +
    JSON.stringify(payload, null, 2).slice(0, 48000);

  const result = await callFoundryChat({
    messages: [
      { role: 'system', content: TBE_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ],
    tier,
    model,
    jsonMode: false,
    maxTokens: 2048
  });

  return {
    analysis: result.content,
    model: result.model,
    tier: result.tier,
    usage: result.usage
  };
}

module.exports = {
  MODELS,
  getAiStatus,
  resolveFoundryUrl,
  parseDatasheetWithFoundry,
  reviewTbeWithFoundry
};
