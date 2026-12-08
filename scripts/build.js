'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// 1. Keep 404.html in sync with index.html
const indexHtml = path.join(ROOT, 'index.html');
const notFoundHtml = path.join(ROOT, '404.html');
fs.copyFileSync(indexHtml, notFoundHtml);
console.log('[build] Synced index.html -> 404.html');

// 2. Syntax-check all JS files
const jsFiles = [
  'server/index.js',
  'server/db.js',
  'server/storage.js',
  'server/ai.js',
  'assets/js/engine.js',
  'assets/js/twin.js',
  'assets/js/app.js'
];

for (const rel of jsFiles) {
  const full = path.join(ROOT, rel);
  execFileSync(process.execPath, ['--check', full], { stdio: 'inherit' });
}
console.log('[build] Syntax verified for ' + jsFiles.length + ' JavaScript files.');

// 3. Deterministic physics engine sanity check
require(path.join(ROOT, 'assets/js/engine.js'));
const engine = globalThis.MyengEngine;
const ph = engine.hydraulicPower(998, 420, 68);
if (!Number.isFinite(ph) || Math.abs(ph - 77.674) > 0.5) {
  throw new Error('Unexpected MyengEngine.hydraulicPower result: ' + ph);
}
console.log('[build] MyengEngine sanity check passed (Ph = ' + ph.toFixed(2) + ' kW).');
console.log('[build] MYENG build complete.');
