# MYENG — Rotating Equipment Intelligence

Azure App Service (Linux, Node 22) deployment of MYENG (`myeng-web-19343`), preserving the Swiss Industrial Craft UI and deterministic engineering math with cloud persistence, Blob Storage datasheet uploads, and Microsoft Foundry AI.

## Architecture

```
server/index.js       Express server on process.env.PORT || 8080 (static UI + /api/*)
server/db.js          Azure PostgreSQL layer (DATABASE_URL with SSL, auto-schema, local fallback)
server/storage.js     Azure Blob Storage layer (AZURE_STORAGE_CONNECTION_STRING, container: uploads)
server/ai.js          Microsoft Foundry AI (Kimi-K3.1-Pro & DeepSeek-V4.1-Flash-1017)
scripts/build.js      Syncs index.html -> 404.html, syntax-checks JS, validates MyengEngine
scripts/verify.js     End-to-end verification suite
index.html            Landing page (/) and full-screen Studio (#studio/tbe|hydraulics|parser)
404.html              Copy of index.html (auto-synced by npm run build)
assets/css/myeng.css  Visual system (Ceramic Stone / Obsidian / Vermilion)
assets/js/engine.js   Deterministic engineering math: pure functions, no DOM
assets/js/app.js      UI: router, TBE matrix, hydraulics studio, Foundry/BYOK parser, reports
```

## Scripts

```bash
npm install
npm run build   # Sync 404.html, syntax-check all JS, validate MyengEngine
npm test        # Run end-to-end verification suite
npm start       # Start Express server on process.env.PORT || 8080
```

## Azure App Settings

Configure these environment variables in Azure App Service (never commit secrets — see `.env.example`):

- `DATABASE_URL` — Azure Database for PostgreSQL connection string (SSL enabled automatically; falls back gracefully to local memory + browser `localStorage` when unset)
- `AZURE_STORAGE_CONNECTION_STRING` — Azure Blob Storage connection string (uploads datasheets/PDFs to container `uploads`)
- `AZURE_AI_ENDPOINT` — OpenAI-compatible Microsoft Foundry endpoint URL
- `AZURE_AI_API_KEY` — Microsoft Foundry API key
- `AZURE_AI_MODEL_PRO` — Optional override (default: `Kimi-K3.1-Pro`)
- `AZURE_AI_MODEL_FAST` — Optional override (default: `DeepSeek-V4.1-Flash-1017`)
