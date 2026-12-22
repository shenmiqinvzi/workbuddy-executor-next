#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { openDatabase } from '../db/database.mjs';
import { legacyOutput, LEGACY_OUTPUTS } from './mapping.mjs';

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      task: { type: 'string' },
      output: { type: 'string', default: 'text' }
    },
    allowPositionals: false
  });
  if (!values.db || !values.task) {
    fail('Usage: legacy-check.mjs --db <sqlite-file> --task <task-id> [--output text|json|artifacts]');
    return;
  }
  if (!LEGACY_OUTPUTS.includes(values.output)) {
    fail(`Unsupported legacy output contract: ${values.output}`);
    return;
  }
  let db;
  try {
    db = openDatabase(values.db);
    const row = db.get('SELECT id, state, result_json FROM tasks WHERE id = ?', values.task);
    if (!row) {
      fail(`Task not found: ${values.task}`);
      return;
    }
    let result = null;
    if (row.result_json) {
      try {
        result = JSON.parse(row.result_json);
      } catch {
        result = null;
      }
    }
    const artifacts = db.all('SELECT id, name, path, sha256, size, created_at FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, rowid ASC', values.task);
    const output = legacyOutput({ result, artifacts }, values.output);
    if (!output.ok) {
      fail(`${output.error} (task=${values.task}, state=${row.state}, output=${values.output})`);
      return;
    }
    process.stdout.write(`${JSON.stringify({ ok: true, taskId: values.task, output: values.output })}\n`);
  } catch (error) {
    fail(`Legacy output check failed: ${error.message}`);
  } finally {
    try { db?.close(); } catch { /* best effort */ }
  }
}

await main();
