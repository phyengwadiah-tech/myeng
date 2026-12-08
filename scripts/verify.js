'use strict';

const assert = require('assert');
const { startServer } = require('../server/index');
const ai = require('../server/ai');

async function run() {
  // 1. Unit-check Foundry URL normalization
  assert.strictEqual(
    ai.resolveFoundryUrl('https://myeng-ai.services.ai.azure.com'),
    'https://myeng-ai.services.ai.azure.com/openai/v1/chat/completions'
  );
  assert.strictEqual(
    ai.resolveFoundryUrl('https://myeng-ai.services.ai.azure.com/openai/v1/'),
    'https://myeng-ai.services.ai.azure.com/openai/v1/chat/completions'
  );
  assert.strictEqual(
    ai.resolveFoundryUrl('https://myeng-ai.services.ai.azure.com/models'),
    'https://myeng-ai.services.ai.azure.com/models/chat/completions'
  );
  assert.strictEqual(
    ai.resolveFoundryUrl('https://myeng-ai.services.ai.azure.com/openai/v1/chat/completions'),
    'https://myeng-ai.services.ai.azure.com/openai/v1/chat/completions'
  );

  // 2. Boot Express server on an ephemeral port
  const server = await startServer(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Static frontend
    const home = await fetch(base + '/');
    assert.strictEqual(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes('MYENG — Rotating Equipment Intelligence'));

    const css = await fetch(base + '/assets/css/myeng.css');
    assert.strictEqual(css.status, 200);

    // Ensure server source is NOT exposed statically
    const leak = await fetch(base + '/server/index.js');
    const leakBody = await leak.text();
    assert.ok(!leakBody.includes("require('express')"), 'Server source must not be served statically');

    // Health & Config
    const health = await (await fetch(base + '/api/health')).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.ai.models.pro, 'Kimi-K3.1-Pro');
    assert.strictEqual(health.ai.models.fast, 'DeepSeek-V4.1-Flash-1017');

    const cfg = await (await fetch(base + '/api/config')).json();
    assert.strictEqual(cfg.storage.container, 'uploads');

    // Projects CRUD (local fallback)
    const putRes = await fetch(base + '/api/projects/pkg-test-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test API 610 Pump',
        template: 'p01',
        state: { project: { tag: 'P-999' } },
        tbeSummary: { recommendedBid: 'Bid A', recommendedTco: 412000 }
      })
    });
    assert.strictEqual(putRes.status, 200);

    const listRes = await (await fetch(base + '/api/projects')).json();
    assert.ok(listRes.projects.some((p) => p.id === 'pkg-test-1'));

    const delRes = await (await fetch(base + '/api/projects/pkg-test-1', { method: 'DELETE' })).json();
    assert.strictEqual(delRes.deleted, true);

    // Uploads (txt datasheet extraction + Blob fallback)
    const form = new FormData();
    form.append('file', new Blob(['Vendor: Sulzer\nModel: OH2-420\nCapEx: USD 95,000\n'], { type: 'text/plain' }), 'sample-quote.txt');
    const upRes = await fetch(base + '/api/uploads', { method: 'POST', body: form });
    assert.strictEqual(upRes.status, 201);
    const upJson = await upRes.json();
    assert.ok(upJson.extractedText.includes('Sulzer'));
    assert.strictEqual(upJson.upload.container, 'uploads');

    // AI endpoints gracefully report 503 when local env vars are absent
    const aiParseRes = await fetch(base + '/api/ai/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Vendor: Sulzer', tier: 'fast' })
    });
    assert.strictEqual(aiParseRes.status, 503);

    const aiTbeRes = await fetch(base + '/api/ai/tbe-assist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: { name: 'Test' }, tier: 'pro' })
    });
    assert.strictEqual(aiTbeRes.status, 503);

    console.log('[verify] All MYENG Azure backend & frontend verification checks passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error('[verify] FAILED:', err);
  process.exit(1);
});
