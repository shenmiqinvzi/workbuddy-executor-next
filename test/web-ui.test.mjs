import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHttpApp } from '../src/gateway/http-server.mjs';
import { createTestEnv, contractFor, waitFor } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..', 'src', 'web');
const WEB_FILES = ['index.html', 'app.js', 'styles.css'];

function readWeb(name) {
  return fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
}

function freeModel(id, label) {
  return {
    id,
    label,
    reasoningEfforts: ['none'],
    pricing: { known: true, inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' }
  };
}

function demoModels() {
  return [
    freeModel('demo-free', 'Free fixture'),
    {
      id: 'demo-paid',
      label: 'Paid fixture',
      reasoningEfforts: ['low'],
      pricing: { known: true, inputPerMillion: 1.25, outputPerMillion: 5, currency: 'USD' }
    },
    {
      id: 'demo-unknown',
      label: 'Unknown price fixture',
      reasoningEfforts: ['none'],
      pricing: { known: false, notes: 'Price is not reported by this fixture.' }
    }
  ];
}

async function request(base, pathname, { cookie = null, method = 'GET', body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (cookie) requestHeaders.Cookie = cookie;
  if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
  if (method !== 'GET' && !('Origin' in requestHeaders)) requestHeaders.Origin = base;
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { response, status: response.status, headers: response.headers, text, json };
}

async function localSession(base) {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  const rawCookie = response.headers.get('set-cookie');
  assert.ok(rawCookie, 'GET / must issue a local session cookie');
  const cookie = rawCookie.split(';')[0];
  assert.match(cookie, /^wbx_session=/);
  return { cookie, html };
}

async function pollTask(base, cookie, taskId, predicate, message = 'task condition') {
  let lastResponse;
  try {
    return await waitFor(async () => {
      const result = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}`, { cookie });
      lastResponse = `${result.status} ${result.text.slice(0, 3500)}`;
      if (result.status !== 200) return undefined;
      return predicate(result.json) ? result.json : undefined;
    }, { timeoutMs: 10000, intervalMs: 40, message });
  } catch (error) {
    throw new Error(`${error.message}; last HTTP response=${lastResponse}`);
  }
}

async function readSse(url, cookie, predicate, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      signal: controller.signal
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (predicate(buffer)) {
        await reader.cancel();
        return buffer;
      }
    }
    throw new Error(`SSE stream ended before the predicate matched. Buffer: ${buffer.slice(0, 1000)}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function findBrowser() {
  const candidates = [
    process.env.WBX_BROWSER_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function dumpBrowserDom(browser, url, profileDir, interact = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(browser, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--window-size=1440,1100',
      url
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let socket = null;
    let connecting = false;
    let settled = false;
    let sequence = 0;
    const pending = new Map();
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* ignore close errors while cleaning up */ }
      try { child.kill(); } catch { /* the browser may already have exited */ }
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`Browser did not finish within 20s. stderr: ${stderr.slice(-1200)}`)), 20000);

    async function inspect(port) {
      let target;
      for (let attempt = 0; attempt < 60 && !target; attempt += 1) {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = await response.json();
        target = targets.find((item) => item.type === 'page' && item.url.startsWith(url));
        if (!target) await new Promise((done) => setTimeout(done, 100));
      }
      if (!target) throw new Error(`No browser page target for ${url}`);
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((opened, failed) => {
        socket.addEventListener('open', opened, { once: true });
        socket.addEventListener('error', () => failed(new Error('DevTools WebSocket failed to open')), { once: true });
      });
      socket.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        if (!message.id || !pending.has(message.id)) return;
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? 'DevTools request failed'));
        else waiter.resolve(message.result);
      });
      const send = (method, params = {}) => new Promise((done, failed) => {
        const id = ++sequence;
        pending.set(id, { resolve: done, reject: failed });
        socket.send(JSON.stringify({ id, method, params }));
      });
      await send('Runtime.enable');
      await send('Page.enable');
      const viewport = process.env.WBX_BROWSER_VIEWPORT?.match(/^(\d+)x(\d+)$/);
      if (viewport) {
        await send('Emulation.setDeviceMetricsOverride', {
          width: Number(viewport[1]),
          height: Number(viewport[2]),
          deviceScaleFactor: 1,
          mobile: true
        });
      }
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const probe = await send('Runtime.evaluate', {
          expression: "(() => { const list = document.querySelector('#task-list'); return Boolean(list) && list.getAttribute('aria-busy') === 'false' && list.children.length > 0 && document.body.innerText.includes('Browser'); })()",
          returnByValue: true
        });
        if (probe.result?.value === true) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      if (interact) await interact(send);
      if (process.env.WBX_BROWSER_SCREENSHOT) {
        const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        fs.writeFileSync(process.env.WBX_BROWSER_SCREENSHOT, Buffer.from(screenshot.data, 'base64'));
      }
      const htmlResult = await send('Runtime.evaluate', {
        expression: 'document.documentElement.outerHTML',
        returnByValue: true
      });
      if (typeof htmlResult.result?.value !== 'string') throw new Error('Browser returned no document HTML');
      return htmlResult.result.value;
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (!match || connecting || settled) return;
      connecting = true;
      const port = new URL(match[1]).port;
      inspect(port).then((dom) => finish(null, dom), (error) => finish(new Error(`${error.message}. stderr: ${stderr.slice(-1200)}`)));
    });
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      if (!settled) finish(new Error(`Browser exited early with code ${code}. stderr: ${stderr.slice(-1200)}`));
    });
  });
}

test('web assets expose accessible states, safe rendering, and explicit API affordances', () => {
  const html = readWeb('index.html');
  const js = readWeb('app.js');
  const css = readWeb('styles.css');

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /class="skip-link" href="#main"/);
  assert.match(html, /<nav class="tabs" aria-label="Primary views">/);
  assert.match(html, /aria-current="page"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<dialog[^>]+id="new-task-dialog"/);
  assert.match(html, /<label[^>]+for="auth-token"/);
  assert.match(html, /id="auth-token"[^>]+type="password"[^>]+autocomplete="off"/);
  assert.match(html, /Credentials stay in this tab's memory and are not saved to browser storage/);
  assert.match(html, /id="task-list"/);
  assert.match(html, /id="state-filter"/);
  assert.match(html, /id="task-search"/);
  assert.match(html, /id="page-size"/);
  assert.match(html, /id="models-dialog"/);
  assert.match(html, /id="task-view"/);
  assert.match(js, /panelHtml\('stats', 'Task statistics'/);
  assert.match(js, /panelHtml\('quota', 'Quota'/);
  assert.match(js, /panelHtml\('workspaces', 'Workspaces'/);
  assert.match(js, /function renderQuotaPanel\(/);
  assert.match(js, /function renderWorkspacesPanel\(/);
  assert.match(js, /function renderStatsPanel\(/);
  assert.match(js, /id="events-heading"/);
  assert.match(js, /function renderEventsSection\(/);
  assert.doesNotMatch(html, /localStorage|sessionStorage/);

  const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(htmlIds).size, htmlIds.length, 'HTML ids must be unique');
  const idSet = new Set(htmlIds);
  const referenced = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(referenced.length > 50, 'the workbench script should bind its DOM explicitly');
  for (const id of referenced) {
    assert.ok(idSet.has(id), `app.js references missing element id: ${id}`);
  }

  assert.match(js, /function escapeHtml\(value\)/);
  assert.match(js, /&amp;.*&lt;.*&gt;.*&quot;.*&#39;/);
  assert.match(js, /escapeHtml\(task\.title/);
  assert.match(js, /escapeHtml\(view\.objective/);
  assert.match(js, /escapeHtml\(review\.summary/);
  assert.match(js, /escapeHtml\(briefError\(attempt\.error\)\)/);
  assert.match(js, /innerHTML = html/);
  assert.doesNotMatch(js, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);

  assert.match(js, /new EventSource\(/);
  assert.match(js, /\/events\?after=/);
  assert.match(js, /addEventListener\('task-event'/);
  assert.match(js, /setInterval\(pollTick/);
  assert.match(js, /state\.stream\.cursor/);
  assert.match(js, /task-event-stream-last-id|stream\.cursor/);
  assert.match(js, /openDialog\(/);
  assert.match(js, /showModal\(/);
  assert.match(js, /\.focus\(\)/);
  assert.match(js, /aria-busy/);

  assert.match(js, /function pricingInfo\(/);
  assert.match(js, /Unknown pricing/);
  assert.match(js, /never presented as free/);
  assert.match(js, /state\.enabledModels = all\.filter\(isModelEnabled\)/);
  assert.match(js, /Unsupported/);
  assert.match(js, /isModelEnabled/);
  assert.match(js, /model\.executorEnabled/);
  assert.match(js, /\/tasks\/\$\{encodeURIComponent\(action\.viewId\)\}\/\$\{action\.endpoint\}/);
  assert.match(js, /confirm-stop/);
  assert.match(js, /expectedRevision/);
  assert.match(js, /expectedAttemptId/);
  assert.match(js, /payload\.input = input/);
  assert.match(js, /escapeHtml\(review\.summary/);

  assert.match(css, /@media/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /min-width|max-width/);
});

test('live gateway serves the workbench assets and supports the full task workbench flow', async (t) => {
  const env = createTestEnv(t, {
    executors: {
      demo: {
        type: 'local',
        enabled: true,
        enableDemoExecutor: true,
        writeFile: 'out.txt',
        content: 'demo output from the workbench test\n',
        waitForInput: true,
        prompt: 'Provide operator input to continue.',
        models: demoModels()
      }
    }
  });
  const { runtime, workspace } = env;
  const app = createHttpApp(runtime);
  const base = await app.listen();
  t.after(() => app.close());

  const unauthorized = await request(base, '/workbench/v1/tasks');
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.text, /UNAUTHORIZED/);

  const session = await localSession(base);
  const cookie = session.cookie;
  assert.match(session.html, /id="new-task-button"/);
  assert.match(session.html, /id="task-view"/);
  assert.match(session.html, /id="system-view"/);

  const jsAsset = await request(base, '/app.js');
  assert.equal(jsAsset.status, 200);
  assert.match(jsAsset.headers.get('content-type') ?? '', /javascript/);
  assert.match(jsAsset.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.match(jsAsset.text, /function escapeHtml/);
  const cssAsset = await request(base, '/styles.css');
  assert.equal(cssAsset.status, 200);
  assert.match(cssAsset.headers.get('content-type') ?? '', /text\/css/);
  assert.match(cssAsset.text, /@media/);

  const health = await request(base, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(typeof health.json.version, 'string');

  const config = await request(base, '/workbench/v1/config', { cookie });
  assert.equal(config.status, 200);
  assert.equal(typeof config.json.version, 'string');
  assert.ok(config.json.config && typeof config.json.config === 'object');

  const models = await request(base, '/workbench/v1/models', { cookie });
  assert.equal(models.status, 200);
  assert.equal(models.json.models.length, 3);
  const modelById = Object.fromEntries(models.json.models.map((model) => [model.modelId, model]));
  assert.equal(modelById['demo-free'].free, true);
  assert.equal(modelById['demo-free'].pricing.known, true);
  assert.equal(modelById['demo-paid'].free, false);
  assert.equal(modelById['demo-paid'].pricing.known, true);
  assert.equal(modelById['demo-paid'].pricing.inputPerMillion, 1.25);
  assert.equal(modelById['demo-paid'].pricing.outputPerMillion, 5);
  assert.equal(modelById['demo-unknown'].pricing.known, false);
  assert.notEqual(modelById['demo-unknown'].free, true);

  const workspaces = await request(base, '/workbench/v1/workspaces', { cookie });
  assert.equal(workspaces.status, 200);
  assert.ok(Array.isArray(workspaces.json.roots) && workspaces.json.roots.length >= 1);
  assert.ok(Array.isArray(workspaces.json.taskWorkspaces));

  const quota = await request(base, '/workbench/v1/quota', { cookie });
  assert.equal(quota.status, 200, `quota failed: ${quota.text}`);
  assert.equal(quota.json.known, false);
  assert.equal(quota.json.remaining, null);
  assert.ok(Array.isArray(quota.json.sources) && quota.json.sources.length === 1);

  const initialStats = await request(base, '/workbench/v1/stats', { cookie });
  assert.equal(initialStats.status, 200);
  assert.equal(initialStats.json.tasks.total, 0);
  assert.equal(typeof initialStats.json.acceptance, 'object');

  const passingCheck = {
    name: 'create-check-file',
    executable: process.execPath,
    args: ['-e', "require('node:fs').writeFileSync('check.txt', 'ok')"],
    cwd: '.',
    timeoutSeconds: 15,
    inputs: ['out.txt']
  };
  const contract = contractFor(workspace, {
    title: 'Workbench integration task',
    objective: 'Exercise every browser workbench API affordance.',
    checks: [passingCheck],
    maxAttempts: 2,
    execution: {
      executorId: 'demo',
      connectionId: 'local',
      providerId: 'demo',
      modelId: 'demo-free',
      reasoningEffort: 'none'
    }
  });

  const created = await request(base, '/workbench/v1/tasks', {
    cookie,
    method: 'POST',
    body: { contract, operationId: 'web-ui-create-1' }
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.state, 'queued');
  const taskId = created.json.id;
  assert.ok(taskId);

  let view = await pollTask(base, cookie, taskId, (task) => task.state === 'waiting_input');
  assert.ok(view.allowedActions.includes('resume'));
  assert.ok(view.allowedActions.includes('cancel'));
  assert.equal(view.currentAttempt.number, 1);

  const filtered = await request(base, '/workbench/v1/tasks?state=waiting_input&executorId=demo&limit=1&offset=0', { cookie });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.json.limit, 1);
  assert.equal(filtered.json.offset, 0);
  assert.ok(filtered.json.total >= 1);
  assert.equal(filtered.json.tasks.length, 1);
  assert.equal(filtered.json.tasks[0].id, taskId);

  const resumeOne = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/resume`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-resume-1',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      input: 'operator input one'
    }
  });
  assert.equal(resumeOne.status, 200);
  assert.ok(['queued', 'running', 'needs_review'].includes(resumeOne.json.state));

  view = await pollTask(
    base,
    cookie,
    taskId,
    (task) => task.state === 'needs_review'
      && task.currentAttempt?.number === 1
      && Boolean(task.latestReview)
      && task.latestReview.attemptId === task.currentAttempt.id
      && task.checks.length === 1
      && task.checks[0].status === 'passed',
    'first attempt to reach a reviewed needs_review state'
  );
  assert.equal(view.currentAttempt.result.input, 'operator input one');
  assert.equal(view.allowedActions.includes('accept'), false, 'command checks alone do not authorize acceptance');
  assert.ok(view.allowedActions.includes('rework'));
  assert.ok(fs.existsSync(path.join(workspace, 'out.txt')));
  assert.ok(fs.existsSync(path.join(workspace, 'check.txt')));

  const detail = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}`, { cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.id, taskId);
  assert.equal(detail.json.title, 'Workbench integration task');
  assert.ok(detail.json.contract && typeof detail.json.contract === 'object');

  const attempts = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/attempts`, { cookie });
  assert.equal(attempts.status, 200);
  assert.ok(Array.isArray(attempts.json.attempts), `attempts endpoint returns a wrapped array: ${attempts.text}`);
  assert.equal(attempts.json.attempts.length, 1);
  assert.equal(attempts.json.attempts[0].number, 1);

  const reviews = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/reviews`, { cookie });
  assert.equal(reviews.status, 200);
  assert.ok(Array.isArray(reviews.json.reviews) && reviews.json.reviews.length >= 1);

  const events = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/events?limit=500`, { cookie });
  assert.equal(events.status, 200);
  assert.ok(Array.isArray(events.json.events) && events.json.events.length >= 1, `task events response: ${events.text.slice(0, 800)}`);
  assert.equal(events.json.events[0].type, 'task.created');
  assert.equal(events.json.nextCursor, events.json.events.at(-1).id);
  const initialCursor = events.json.nextCursor;

  const stream = await readSse(
    `${base}/workbench/v1/events?after=0`,
    cookie,
    (text) => text.includes('event: hello')
      && text.includes('event: task-event')
      && text.includes('"taskId":"' + taskId + '"')
  );
  assert.match(stream, /event: hello/);
  assert.match(stream, /id: \d+\nevent: task-event/);
  const lastEventId = Number(stream.match(/id: (\d+)\nevent: task-event/)[1]);
  assert.ok(lastEventId > 0);

  const reconnect = await readSse(
    `${base}/workbench/v1/events?after=${lastEventId}`,
    cookie,
    (text) => text.includes('event: hello') && text.includes(`"cursor":${lastEventId}`)
  );
  assert.match(reconnect, new RegExp(`"cursor":${lastEventId}`));

  const rework = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/rework`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-rework-1',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      reason: 'Review the operator request in a fresh attempt.'
    }
  });
  assert.equal(rework.status, 200);
  assert.ok(['queued', 'running', 'waiting_input'].includes(rework.json.state));

  view = await pollTask(
    base,
    cookie,
    taskId,
    (task) => task.state === 'waiting_input' && task.currentAttempt?.number === 2,
    'second attempt to wait for input'
  );
  assert.equal(view.attemptCount, 2);
  const resumeTwo = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/resume`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-resume-2',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      input: 'operator input two'
    }
  });
  assert.equal(resumeTwo.status, 200);
  view = await pollTask(
    base,
    cookie,
    taskId,
    (task) => task.state === 'needs_review'
      && task.currentAttempt?.number === 2
      && task.currentAttempt.state === 'completed'
      && task.checks.some((check) => check.status === 'passed'),
    'second attempt to reach needs_review'
  );
  assert.equal(view.currentAttempt.result.input, 'operator input two');

  const manualReview = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/reviews`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-review-1',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      verdict: 'passed',
      summary: 'Manual review note from the integration test.',
      reviewer: 'integration-reviewer',
      independent: false
    }
  });
  assert.equal(manualReview.status, 201);
  assert.equal(manualReview.json.review.reviewer, 'integration-reviewer');
  assert.equal(manualReview.json.review.independent, false);
  assert.equal(manualReview.json.task.latestReview.id, manualReview.json.review.id);
  assert.equal(manualReview.json.task.allowedActions.includes('accept'), false);
  view = manualReview.json.task;
  // Only the server-side verified reviewer pipeline may mint an independent
  // review.  The test fixture calls that trusted seam directly, then exercises
  // the public HTTP acceptance route with the resulting review.
  view = runtime.service.createManualReview(taskId, {
    operationId: 'web-ui-verified-review-1',
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt.id,
    verdict: 'passed',
    summary: 'Server-verified independent review fixture.',
    reviewer: 'fixture-verified-reviewer',
    independent: true,
    reviewerIndependentVerified: true,
    actor: 'test'
  }).task;
  assert.equal(view.latestReview.independent, true);
  assert.ok(view.allowedActions.includes('accept'));

  const accepted = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/accept`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-accept-1',
      expectedRevision: view.revision,
      expectedAttemptId: view.currentAttempt.id,
      reviewId: view.latestReview.id
    }
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.state, 'accepted');
  assert.deepEqual(accepted.json.allowedActions, []);
  assert.ok(accepted.json.finishedAt);

  const laterEvents = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/events?limit=500`, { cookie });
  assert.equal(laterEvents.status, 200);
  assert.ok(laterEvents.json.events.length > 1, `task lifecycle adds events after creation (${laterEvents.text.slice(0, 3000)})`);
  const defaultEvents = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/events`, { cookie });
  assert.equal(defaultEvents.status, 200);
  assert.equal(defaultEvents.json.events.length, laterEvents.json.events.length, 'the default event page uses the documented limit rather than truncating to one row');
  assert.ok(laterEvents.json.nextCursor > initialCursor);
  const afterCursor = await request(
    base,
    `/workbench/v1/tasks/${encodeURIComponent(taskId)}/events?after=${initialCursor}&limit=500`,
    { cookie }
  );
  assert.equal(afterCursor.status, 200);
  assert.ok(afterCursor.json.events.length >= 1);
  assert.ok(afterCursor.json.events.every((event) => event.id > initialCursor));
  assert.ok(afterCursor.json.nextCursor > initialCursor);

  const exported = await request(base, `/workbench/v1/tasks/${encodeURIComponent(taskId)}/export`, { cookie });
  assert.equal(exported.status, 200);
  assert.equal(exported.json.schemaVersion, 1);
  assert.equal(exported.json.task.state, 'accepted');
  assert.equal(exported.json.attempts.length, 2);
  assert.ok(exported.json.reviews.length >= 2);
  assert.ok(exported.json.events.length > 0);
  assert.ok(exported.json.audit.length > 0);
  assert.equal(exported.text.includes(runtime.token), false, 'export must not include the bearer token');

  const secondContract = { ...contract, title: 'Cancellation fixture', workspace };
  const second = await request(base, '/workbench/v1/tasks', {
    cookie,
    method: 'POST',
    body: { contract: secondContract, operationId: 'web-ui-create-2' }
  });
  assert.equal(second.status, 201);
  const secondId = second.json.id;
  const secondView = await pollTask(base, cookie, secondId, (task) => task.state === 'waiting_input');
  const cancelled = await request(base, `/workbench/v1/tasks/${encodeURIComponent(secondId)}/cancel`, {
    cookie,
    method: 'POST',
    body: {
      operationId: 'web-ui-cancel-1',
      expectedRevision: secondView.revision,
      expectedAttemptId: secondView.currentAttempt.id,
      reason: 'Cancel the waiting task from the workbench test.'
    }
  });
  assert.equal(cancelled.status, 200);
  assert.ok(['waiting_stop', 'cancelled'].includes(cancelled.json.state));
  const cancelledView = await pollTask(base, cookie, secondId, (task) => task.state === 'cancelled');
  assert.equal(cancelledView.currentAttempt.state, 'cancelled');

  const acceptedList = await request(base, '/workbench/v1/tasks?state=accepted&executorId=demo&limit=10&offset=0', { cookie });
  assert.equal(acceptedList.status, 200);
  assert.equal(acceptedList.json.total, 1);
  assert.equal(acceptedList.json.tasks.length, 1);
  assert.equal(acceptedList.json.tasks[0].id, taskId);

  const pageOne = await request(base, '/workbench/v1/tasks?limit=1&offset=0', { cookie });
  const pageTwo = await request(base, '/workbench/v1/tasks?limit=1&offset=1', { cookie });
  assert.equal(pageOne.status, 200);
  assert.equal(pageTwo.status, 200);
  assert.equal(pageOne.json.total, 2);
  assert.equal(pageOne.json.tasks.length, 1);
  assert.equal(pageTwo.json.tasks.length, 1);
  assert.notEqual(pageOne.json.tasks[0].id, pageTwo.json.tasks[0].id);

  const workspacesAfter = await request(base, '/workbench/v1/workspaces', { cookie });
  assert.equal(workspacesAfter.status, 200);
  assert.ok(workspacesAfter.json.taskWorkspaces.length >= 1);

  const statsAfter = await request(base, '/workbench/v1/stats', { cookie });
  assert.equal(statsAfter.status, 200);
  assert.equal(statsAfter.json.tasks.total, 2);
  assert.equal(statsAfter.json.tasks.byState.accepted, 1);
  assert.equal(statsAfter.json.tasks.byState.cancelled, 1);
  assert.ok(statsAfter.json.attempts.total >= 2);
  assert.ok(statsAfter.json.checks.byStatus.passed >= 2);
});

const browserBinary = findBrowser();

test('real browser boots the workbench, blocks injected markup, and confirms explicit model choices', { skip: browserBinary ? false : 'No supported Chrome or Edge binary is installed' }, async (t) => {
  const env = createTestEnv(t, {
    executors: {
      demo: {
        type: 'local',
        enabled: true,
        enableDemoExecutor: true,
        writeFile: 'out.txt',
        content: 'browser fixture output\n',
        waitForInput: false,
        models: demoModels()
      }
    }
  });
  const { runtime, workspace } = env;
  const app = createHttpApp(runtime);
  const base = await app.listen();
  t.after(() => app.close());

  const { cookie } = await localSession(base);
  const injected = '<img src=x onerror="window.__xss=1">';
  const contract = contractFor(workspace, {
    title: 'Browser <b>smoke</b>',
    objective: `Browser render probe ${injected}`,
    checks: [],
    execution: {
      executorId: 'demo',
      connectionId: 'local',
      providerId: 'demo',
      modelId: 'demo-free',
      reasoningEffort: 'none'
    }
  });
  const created = await request(base, '/workbench/v1/tasks', {
    cookie,
    method: 'POST',
    body: { contract, operationId: 'web-ui-browser-seed' }
  });
  assert.equal(created.status, 201);
  await pollTask(base, cookie, created.json.id, (task) => task.state === 'needs_review', 'seeded browser task to reach needs_review');

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbx-browser-profile-'));
  t.after(async () => {
    let lastError;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
        return;
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error;
        await new Promise((done) => setTimeout(done, 150));
      }
    }
    throw lastError;
  });
  const dialogProbe = await dumpBrowserDom(browserBinary, `${base}/`, profileDir, async (send) => {
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Browser evaluation failed');
      }
      return result.result?.value;
    };
    assert.equal(await evaluate('window.__xss === undefined'), true, 'injected event handlers did not execute');
    const probe = await evaluate(`(async () => {
      document.querySelector('#new-task-button').click();
      const deadline = Date.now() + 5000;
      while (document.querySelector('#model-choice').options.length < 4 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 50));
      }
      const model = document.querySelector('#model-choice');
      const reasoning = document.querySelector('#reasoning-choice');
      const confirm = document.querySelector('#confirm-selection');
      const warning = document.querySelector('#price-warning');
      const create = document.querySelector('#create-task-button');
      const options = [...model.options].map((option) => option.textContent);
      const snapshot = () => ({
        badge: document.querySelector('#selected-model-badge').textContent,
        detail: document.querySelector('#selected-price-detail').textContent,
        warningHidden: warning.hidden,
        warningText: warning.textContent,
        confirmDisabled: confirm.disabled,
        confirmChecked: confirm.checked,
        createDisabled: create.disabled
      });
      const choose = (needle) => {
        const option = [...model.options].find((item) => item.textContent.includes(needle));
        if (!option) throw new Error('Missing model option: ' + needle);
        model.value = option.value;
        model.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const chooseReasoning = (value) => {
        reasoning.value = value;
        reasoning.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const tick = () => new Promise((done) => setTimeout(done, 20));
      choose('demo-free');
      chooseReasoning('none');
      await tick();
      const free = snapshot();
      choose('demo-paid');
      await tick();
      const paidUnconfirmed = snapshot();
      chooseReasoning('low');
      await tick();
      confirm.checked = true;
      confirm.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
      const paidConfirmed = snapshot();
      choose('demo-unknown');
      await tick();
      const unknownReset = snapshot();
      chooseReasoning('none');
      await tick();
      confirm.checked = true;
      confirm.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
      const unknownConfirmed = snapshot();
      return {
        open: document.querySelector('#new-task-dialog').open,
        options,
        free,
        paidUnconfirmed,
        paidConfirmed,
        unknownReset,
        unknownConfirmed
      };
    })()`);
    assert.equal(probe.open, true, 'New task opens the dialog');
    assert.equal(probe.options.length, 4, `the dialog lists the placeholder and all three enabled models: ${JSON.stringify(probe.options)}`);
    assert.match(probe.options.join(' | '), /Free/);
    assert.match(probe.options.join(' | '), /Paid/);
    assert.match(probe.options.join(' | '), /Unknown pricing/);

    assert.equal(probe.free.badge, 'Free');
    assert.equal(probe.free.warningHidden, true, 'a verified zero price needs no warning');
    assert.equal(probe.free.createDisabled, true, 'the task cannot be created before explicit confirmation');

    assert.equal(probe.paidUnconfirmed.badge, 'Paid');
    assert.equal(probe.paidUnconfirmed.warningHidden, false, 'paid pricing is surfaced before creation');
    assert.match(probe.paidUnconfirmed.detail, /USD 1\.25 input \/ 5 output/);
    assert.equal(probe.paidUnconfirmed.confirmChecked, false, 'changing the model clears the previous confirmation');
    assert.equal(probe.paidConfirmed.createDisabled, false, 'Create enables only after reasoning and explicit confirmation');

    assert.equal(probe.unknownReset.badge, 'Unknown pricing');
    assert.equal(probe.unknownReset.warningHidden, false, 'unknown pricing is never presented as free');
    assert.match(probe.unknownReset.warningText, /Unknown is not treated as free/);
    assert.equal(probe.unknownReset.confirmChecked, false);
    assert.equal(probe.unknownConfirmed.createDisabled, false);
  });
  const dom = dialogProbe;
  assert.match(dom, /id="task-list"/);
  assert.ok(dom.includes('Browser &lt;b&gt;smoke&lt;/b&gt;'), `task title is rendered as escaped text in the task list; DOM excerpt: ${dom.slice(dom.indexOf('id="task-list"'), dom.indexOf('id="task-list"') + 1800)}`);
  assert.ok(dom.includes('Needs review'), 'seeded task state is rendered by the browser');
  assert.equal(/<img\b/i.test(dom), false, 'injected image markup is shown as text rather than inserted as an element');
});

test('unknown executor outcomes expose confirm-stop and settle through the HTTP endpoint', async (t) => {
  const env = createTestEnv(t, {
    executors: {
      stuck: {
        type: 'local',
        enabled: true,
        enableDemoExecutor: true,
        unknown: true,
        models: [freeModel('stuck-model', 'Stuck fixture')]
      }
    }
  });
  const { runtime, workspace } = env;
  const app = createHttpApp(runtime);
  const base = await app.listen();
  t.after(() => app.close());

  const { cookie } = await localSession(base);
  const contract = contractFor(workspace, {
    title: 'Unknown outcome fixture',
    objective: 'Verify confirm-stop from the workbench.',
    scope: ['out.txt'],
    checks: [],
    maxAttempts: 1,
    execution: {
      executorId: 'stuck',
      connectionId: 'local',
      providerId: 'stuck',
      modelId: 'stuck-model',
      reasoningEffort: 'none'
    }
  });
  const created = await request(base, '/workbench/v1/tasks', {
    cookie,
    method: 'POST',
    body: { contract, operationId: 'web-ui-unknown-create' }
  });
  assert.equal(created.status, 201);
  const view = await pollTask(base, cookie, created.json.id, (task) => task.state === 'unknown');
  assert.ok(view.allowedActions.includes('confirm_stop'));
  assert.equal(view.stopConfirmed, false);

  const stopped = await request(base, `/workbench/v1/tasks/${encodeURIComponent(created.json.id)}/confirm-stop`, {
    cookie,
    method: 'POST',
    body: {
      attemptId: view.currentAttempt.id,
      stopEvidence: {
        confirmed: true,
        source: 'not_running',
        at: new Date().toISOString(),
        note: 'The integration test verified the fixture was not running.'
      }
    }
  });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.state, 'failed');
  assert.equal(stopped.json.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(stopped.json.currentAttempt.state, 'failed');
  assert.equal(stopped.json.stopConfirmed, true);
});
