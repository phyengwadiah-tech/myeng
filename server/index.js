'use strict';

require('dotenv').config();

const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const path = require('path');

const db = require('./db');
const storage = require('./storage');
const ai = require('./ai');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8080;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
app.use(compression());
app.use(express.json({ limit: '2mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 } // 15 MB
});

function csvToText(txt) {
  return String(txt || '').split(/\r?\n/).map((row) => {
    const cells = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      if (ch === '"') {
        if (q && row[i + 1] === '"') { cur += '"'; i++; }
        else q = !q;
      } else if ((ch === ',' || ch === ';' || ch === '\t') && !q) {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    const clean = cells.filter((c) => c !== '');
    return clean.length > 1 ? clean[0] + ': ' + clean.slice(1).join(' ') : (clean[0] || '');
  }).join('\n');
}

/* =========================================================================
   API Routes
   ========================================================================= */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'myeng',
    node: process.version,
    uptime: Math.round(process.uptime()),
    database: db.getDbStatus(),
    storage: storage.getStorageStatus(),
    ai: ai.getAiStatus()
  });
});

app.get('/api/config', (req, res) => {
  const dbStatus = db.getDbStatus();
  const storageStatus = storage.getStorageStatus();
  const aiStatus = ai.getAiStatus();
  res.json({
    database: {
      configured: dbStatus.configured,
      connected: dbStatus.connected,
      mode: dbStatus.mode
    },
    storage: {
      configured: storageStatus.configured,
      ready: storageStatus.ready,
      container: storageStatus.container
    },
    ai: {
      configured: aiStatus.configured,
      models: aiStatus.models
    }
  });
});

// --- Projects (PostgreSQL with graceful local fallback) ---

app.get('/api/projects', async (req, res, next) => {
  try {
    const projects = await db.listProjects(req.query.limit);
    res.json({
      mode: db.getDbStatus().mode,
      projects
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/projects/:id', async (req, res, next) => {
  try {
    const project = await db.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    res.json({ project });
  } catch (err) {
    next(err);
  }
});

app.put('/api/projects/:id', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.state || typeof body.state !== 'object') {
      return res.status(400).json({ error: 'Project state object is required.' });
    }
    const project = await db.upsertProject({
      id: req.params.id,
      name: body.name,
      template: body.template,
      state: body.state,
      tbeSummary: body.tbeSummary
    });
    res.json({ mode: db.getDbStatus().mode, project });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/projects/:id', async (req, res, next) => {
  try {
    const deleted = await db.deleteProject(req.params.id);
    res.json({ deleted });
  } catch (err) {
    next(err);
  }
});

// --- Analyses ---

app.get('/api/analyses', async (req, res, next) => {
  try {
    const analyses = await db.listAnalyses(req.query.limit);
    res.json({ mode: db.getDbStatus().mode, analyses });
  } catch (err) {
    next(err);
  }
});

app.post('/api/analyses', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.extracted || typeof body.extracted !== 'object') {
      return res.status(400).json({ error: 'Extracted object is required.' });
    }
    const analysis = await db.saveAnalysis({
      projectId: body.projectId,
      filename: body.filename,
      blobName: body.blobName,
      blobUrl: body.blobUrl,
      contentType: body.contentType,
      fileSize: body.fileSize,
      engine: body.engine || 'local',
      model: body.model,
      extracted: body.extracted,
      rawExcerpt: body.rawExcerpt
    });
    res.status(201).json({ analysis });
  } catch (err) {
    next(err);
  }
});

// --- Uploads (Azure Blob Storage container: uploads + PDF/TXT/CSV text extraction) ---

app.get('/api/uploads', async (req, res, next) => {
  try {
    const files = await storage.listDatasheets(req.query.limit);
    res.json({
      storage: storage.getStorageStatus(),
      files
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/uploads', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded (expected form field "file").' });
    }

    const originalName = req.file.originalname || 'datasheet.txt';
    const ext = path.extname(originalName).toLowerCase().replace('.', '');
    const allowed = ['pdf', 'txt', 'csv'];
    if (!allowed.includes(ext)) {
      return res.status(400).json({ error: 'Unsupported file type. Upload a .pdf, .txt, or .csv datasheet.' });
    }

    const projectId = req.body && req.body.projectId ? String(req.body.projectId) : null;

    // 1. Store raw engineering datasheet/PDF in Azure Blob Storage (container: uploads)
    const uploadResult = await storage.uploadDatasheet({
      buffer: req.file.buffer,
      originalName,
      contentType: req.file.mimetype,
      projectId
    });

    // 2. Extract readable text for the Datasheet Parser
    let extractedText = '';
    let pageCount = null;
    if (ext === 'pdf') {
      const pdfData = await pdfParse(req.file.buffer);
      extractedText = String(pdfData.text || '').trim();
      pageCount = pdfData.numpages || null;
    } else if (ext === 'csv') {
      extractedText = csvToText(req.file.buffer.toString('utf8'));
    } else {
      extractedText = req.file.buffer.toString('utf8');
    }

    res.status(201).json({
      upload: uploadResult,
      extractedText,
      pageCount
    });
  } catch (err) {
    next(err);
  }
});

// --- Microsoft Foundry AI (Kimi-K3.1-Pro & DeepSeek-V4.1-Flash-1017) ---

app.post('/api/ai/parse', async (req, res, next) => {
  try {
    const body = req.body || {};
    const tier = body.tier === 'pro' ? 'pro' : 'fast';
    const result = await ai.parseDatasheetWithFoundry({
      text: body.text,
      tier,
      model: body.model
    });

    // Best-effort persist analysis to PostgreSQL
    let analysisId = null;
    try {
      const saved = await db.saveAnalysis({
        projectId: body.projectId || null,
        filename: body.filename || null,
        blobName: body.blobName || null,
        blobUrl: body.blobUrl || null,
        contentType: body.contentType || null,
        fileSize: body.fileSize || null,
        engine: 'foundry',
        model: result.model,
        extracted: result.extracted,
        rawExcerpt: String(body.text || '').slice(0, 1200)
      });
      analysisId = saved.id;
    } catch (dbErr) {
      console.warn('[ai/parse] Could not save analysis record:', dbErr.message);
    }

    res.json({
      extracted: result.extracted,
      model: result.model,
      tier: result.tier,
      usage: result.usage,
      analysisId
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/tbe-assist', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.project || typeof body.project !== 'object') {
      return res.status(400).json({ error: 'Project data is required.' });
    }
    const tier = body.tier === 'fast' ? 'fast' : 'pro';
    const result = await ai.reviewTbeWithFoundry({
      project: body.project,
      evaluation: body.evaluation || null,
      question: body.question || '',
      tier,
      model: body.model
    });

    res.json({
      analysis: result.analysis,
      model: result.model,
      tier: result.tier,
      usage: result.usage
    });
  } catch (err) {
    next(err);
  }
});

// Unknown API routes return JSON 404
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

/* =========================================================================
   Static Frontend (Swiss Industrial Craft UI — exact files preserved)
   ========================================================================= */

app.use('/assets', express.static(path.join(ROOT, 'assets'), {
  maxAge: '1d',
  etag: true
}));

app.get('/favicon.svg', (req, res) => {
  res.sendFile(path.join(ROOT, 'favicon.svg'));
});

app.get('/engine-signature-v1.png', (req, res) => {
  res.sendFile(path.join(ROOT, 'engine-signature-v1.png'));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

// Error handler
app.use((err, req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File exceeds the 15 MB upload limit.' });
  }
  const status = err && err.statusCode ? err.statusCode : 500;
  const message = err && err.message ? err.message : 'Internal server error.';
  if (status >= 500) {
    console.error('[server] Error:', err);
  }
  res.status(status).json({ error: message });
});

async function startServer(port = PORT) {
  await Promise.all([
    db.initDatabase(),
    storage.initStorage()
  ]);

  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`[myeng] Listening on port ${boundPort} (AI configured: ${ai.getAiStatus().configured})`);
      resolve(server);
    });

    const shutdown = async () => {
      server.close(async () => {
        await db.closeDatabase();
        process.exit(0);
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
