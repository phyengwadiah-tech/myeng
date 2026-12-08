'use strict';

const { Pool } = require('pg');
const crypto = require('crypto');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS myeng_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  template TEXT,
  state JSONB NOT NULL,
  tbe_summary JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_myeng_projects_updated
  ON myeng_projects (updated_at DESC);

CREATE TABLE IF NOT EXISTS myeng_analyses (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES myeng_projects(id) ON DELETE SET NULL,
  filename TEXT,
  blob_name TEXT,
  blob_url TEXT,
  content_type TEXT,
  file_size INTEGER,
  engine TEXT NOT NULL,
  model TEXT,
  extracted JSONB NOT NULL,
  raw_excerpt TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_myeng_analyses_created
  ON myeng_analyses (created_at DESC);
`;

let pool = null;
let dbConnected = false;
let dbError = null;

// Graceful in-memory fallback when DATABASE_URL is absent locally
const memoryProjects = new Map();
const memoryAnalyses = [];

function shouldUseSsl(connectionString) {
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return true;
  if (/sslmode=disable/i.test(connectionString)) return false;
  if (/@(localhost|127\.0\.0\.1)(:|\/)/i.test(connectionString) && !/sslmode=require/i.test(connectionString)) {
    return false;
  }
  // Azure Database for PostgreSQL requires SSL
  return true;
}

async function initDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    dbConnected = false;
    dbError = null;
    console.log('[db] DATABASE_URL not set — running with local fallback storage.');
    return { configured: false, connected: false, mode: 'memory-fallback' };
  }

  try {
    const useSsl = shouldUseSsl(connectionString);
    pool = new Pool({
      connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    });

    pool.on('error', (err) => {
      console.error('[db] Unexpected idle client error:', err.message);
      dbError = err.message;
    });

    await pool.query('SELECT 1');
    await pool.query(SCHEMA_SQL);
    dbConnected = true;
    dbError = null;
    console.log('[db] Connected to PostgreSQL (SSL: ' + useSsl + ') and verified schema.');
    return { configured: true, connected: true, mode: 'postgresql' };
  } catch (err) {
    dbConnected = false;
    dbError = err.message;
    console.error('[db] PostgreSQL initialization failed — falling back to local memory:', err.message);
    if (pool) {
      try { await pool.end(); } catch (_) { /* ignore */ }
      pool = null;
    }
    return { configured: true, connected: false, mode: 'memory-fallback', error: err.message };
  }
}

function getDbStatus() {
  return {
    configured: Boolean(process.env.DATABASE_URL),
    connected: dbConnected,
    mode: dbConnected ? 'postgresql' : 'memory-fallback',
    ...(dbError ? { error: dbError } : {})
  };
}

function rowToProject(row) {
  return {
    id: row.id,
    name: row.name,
    template: row.template || null,
    state: row.state,
    tbeSummary: row.tbe_summary || null,
    updated: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined
  };
}

async function listProjects(limit = 50) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  if (dbConnected && pool) {
    const res = await pool.query(
      'SELECT id, name, template, state, tbe_summary, created_at, updated_at FROM myeng_projects ORDER BY updated_at DESC LIMIT $1',
      [safeLimit]
    );
    return res.rows.map(rowToProject);
  }
  return Array.from(memoryProjects.values())
    .sort((a, b) => b.updated - a.updated)
    .slice(0, safeLimit);
}

async function getProject(id) {
  if (dbConnected && pool) {
    const res = await pool.query(
      'SELECT id, name, template, state, tbe_summary, created_at, updated_at FROM myeng_projects WHERE id = $1',
      [id]
    );
    return res.rows[0] ? rowToProject(res.rows[0]) : null;
  }
  return memoryProjects.get(id) || null;
}

async function upsertProject(project) {
  const now = Date.now();
  const id = String(project.id || ('p' + now.toString(36) + crypto.randomBytes(3).toString('hex'))).slice(0, 120);
  const name = String(project.name || 'Untitled package').slice(0, 180);
  const template = project.template ? String(project.template).slice(0, 60) : null;
  const state = project.state && typeof project.state === 'object' ? project.state : {};
  const tbeSummary = project.tbeSummary && typeof project.tbeSummary === 'object' ? project.tbeSummary : null;

  if (dbConnected && pool) {
    const res = await pool.query(
      `INSERT INTO myeng_projects (id, name, template, state, tbe_summary, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         template = EXCLUDED.template,
         state = EXCLUDED.state,
         tbe_summary = COALESCE(EXCLUDED.tbe_summary, myeng_projects.tbe_summary),
         updated_at = NOW()
       RETURNING id, name, template, state, tbe_summary, created_at, updated_at`,
      [id, name, template, JSON.stringify(state), tbeSummary ? JSON.stringify(tbeSummary) : null]
    );
    return rowToProject(res.rows[0]);
  }

  const record = { id, name, template, state, tbeSummary, updated: now };
  memoryProjects.set(id, record);
  return record;
}

async function deleteProject(id) {
  if (dbConnected && pool) {
    const res = await pool.query('DELETE FROM myeng_projects WHERE id = $1', [id]);
    return res.rowCount > 0;
  }
  return memoryProjects.delete(id);
}

async function saveAnalysis(entry) {
  const id = String(entry.id || ('a' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'))).slice(0, 120);
  const record = {
    id,
    projectId: entry.projectId ? String(entry.projectId).slice(0, 120) : null,
    filename: entry.filename ? String(entry.filename).slice(0, 260) : null,
    blobName: entry.blobName ? String(entry.blobName).slice(0, 500) : null,
    blobUrl: entry.blobUrl ? String(entry.blobUrl).slice(0, 1000) : null,
    contentType: entry.contentType ? String(entry.contentType).slice(0, 120) : null,
    fileSize: Number.isFinite(Number(entry.fileSize)) ? Math.round(Number(entry.fileSize)) : null,
    engine: String(entry.engine || 'foundry').slice(0, 60),
    model: entry.model ? String(entry.model).slice(0, 120) : null,
    extracted: entry.extracted && typeof entry.extracted === 'object' ? entry.extracted : {},
    rawExcerpt: entry.rawExcerpt ? String(entry.rawExcerpt).slice(0, 2000) : null,
    createdAt: new Date().toISOString()
  };

  if (dbConnected && pool) {
    try {
      const res = await pool.query(
        `INSERT INTO myeng_analyses
           (id, project_id, filename, blob_name, blob_url, content_type, file_size, engine, model, extracted, raw_excerpt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
         RETURNING id, project_id, filename, blob_name, blob_url, content_type, file_size, engine, model, extracted, raw_excerpt, created_at`,
        [
          record.id,
          record.projectId,
          record.filename,
          record.blobName,
          record.blobUrl,
          record.contentType,
          record.fileSize,
          record.engine,
          record.model,
          JSON.stringify(record.extracted),
          record.rawExcerpt
        ]
      );
      const r = res.rows[0];
      return {
        id: r.id,
        projectId: r.project_id,
        filename: r.filename,
        blobName: r.blob_name,
        blobUrl: r.blob_url,
        contentType: r.content_type,
        fileSize: r.file_size,
        engine: r.engine,
        model: r.model,
        extracted: r.extracted,
        createdAt: r.created_at
      };
    } catch (err) {
      // If FK fails because project hasn't been synced yet, retry with null project_id
      if (err.code === '23503' && record.projectId) {
        return saveAnalysis({ ...entry, id, projectId: null });
      }
      throw err;
    }
  }

  memoryAnalyses.unshift(record);
  if (memoryAnalyses.length > 100) memoryAnalyses.length = 100;
  return record;
}

async function listAnalyses(limit = 30) {
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  if (dbConnected && pool) {
    const res = await pool.query(
      `SELECT id, project_id, filename, blob_name, blob_url, content_type, file_size, engine, model, extracted, created_at
       FROM myeng_analyses ORDER BY created_at DESC LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      filename: r.filename,
      blobName: r.blob_name,
      blobUrl: r.blob_url,
      contentType: r.content_type,
      fileSize: r.file_size,
      engine: r.engine,
      model: r.model,
      extracted: r.extracted,
      createdAt: r.created_at
    }));
  }
  return memoryAnalyses.slice(0, safeLimit);
}

async function closeDatabase() {
  if (pool) {
    await pool.end();
    pool = null;
    dbConnected = false;
  }
}

module.exports = {
  initDatabase,
  getDbStatus,
  listProjects,
  getProject,
  upsertProject,
  deleteProject,
  saveAnalysis,
  listAnalyses,
  closeDatabase
};
