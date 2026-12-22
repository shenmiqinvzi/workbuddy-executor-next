import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'src', 'web', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'web', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'src', 'web', 'styles.css'), 'utf8');

test('read-only Web workbench ships a visible banner and disables write affordances', () => {
  assert.match(html, /id="readonly-banner"[^>]*role="status"[^>]*hidden/);
  assert.match(css, /is-readonly/);
  assert.match(app, /function isReadOnlyPayload\(data\)/);
  assert.match(app, /data\?\.readOnly === true \|\| data\?\.config\?\.server\?\.readOnly === true/);
  assert.match(app, /elements\.readonlyBanner\.hidden = !next/);
  assert.match(app, /elements\.newTaskButton\.disabled = next/);
  assert.match(app, /elements\.createTaskButton\.disabled = next/);
  assert.match(app, /function rejectReadOnlyAction\(\)/);
  assert.match(app, /Read-only mode: write actions are disabled\./);
  assert.match(app, /state\.readOnly && normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD'/);
  assert.match(app, /state\.readOnly \? \[\] : allowed\.filter/);
  assert.match(app, /state\.readOnly && \(Object\.hasOwn\(ACTION_LABELS, action\)/);
});

test('read-only task deep links are supported, and write dialogs close on mode change', () => {
  assert.match(app, /new URLSearchParams\(window\.location\.search\)\.get\('task'\)/);
  assert.match(app, /hashchange/);
  assert.match(app, /if \(!next\) return;\s+closeAllDialogs\(\)/);
  assert.match(app, /state\.review = null/);
  assert.match(app, /state\.acceptReady = false/);
});
