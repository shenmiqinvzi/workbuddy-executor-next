#!/usr/bin/env node
// Deterministic independent reviewer used only by the opt-in Codex smoke test.
// It verifies file bytes and manifest hashes against the isolated snapshot.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const request = JSON.parse(fs.readFileSync(process.env.WBX_REVIEW_REQUEST, 'utf8'));
const artifact = (request.artifacts ?? []).find((item) => item.path === 'answer.txt');
const workspace = process.env.WBX_REVIEW_WORKSPACE;
if (!artifact || !workspace || !request.protocol?.startsWith('wbx-reviewer/')) {
  console.log(JSON.stringify({ verdict: 'failed', summary: 'Required review request fields are absent.', evidence: [] }));
  process.exit(0);
}
const file = path.join(workspace, 'answer.txt');
const bytes = fs.readFileSync(file);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const expected = bytes.toString('utf8').trim() === 'CODEX_E2E_OK';
const hashMatches = sha256 === artifact.sha256;
console.log(JSON.stringify({
  verdict: expected && hashMatches ? 'passed' : 'failed',
  summary: expected && hashMatches
    ? 'The isolated answer.txt artifact matches CODEX_E2E_OK and its manifest hash.'
    : `Review failed: contentMatches=${expected}, hashMatches=${hashMatches}.`,
  evidence: [{ path: 'answer.txt', sha256 }]
}));
