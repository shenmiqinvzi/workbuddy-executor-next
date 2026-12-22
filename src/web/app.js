const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  view: 'tasks',
  tasks: [],
  total: 0,
  tasksSeq: 0,
  tasksSignature: '',
  selectedId: null,
  selectedSeq: 0,
  selectedSignature: '',
  taskView: null,
  events: [],
  attempts: [],
  reviews: [],
  models: [],
  enabledModels: [],
  stats: null,
  quota: null,
  workspaces: null,
  config: null,
  health: null,
  refreshing: false,
  lastSystemRefresh: 0,
  toastTimer: null
};

const elements = {
  layout: $('#layout'),
  health: $('#health'),
  refreshButton: $('#refresh-button'),
  tabTasks: $('#tab-tasks'),
  tabSystem: $('#tab-system'),
  sidebar: $('.sidebar'),
  main: $('#main'),
  emptyState: $('#empty-state'),
  taskView: $('#task-view'),
  inspector: $('#inspector'),
  inspectorContent: $('#inspector-content'),
  inspectorTitle: $('#inspector-title'),
  taskList: $('#task-list'),
  taskCount: $('#task-count'),
  stateFilter: $('#state-filter'),
  taskSearch: $('#task-search'),
  newTaskButton: $('#new-task-button'),
  newTaskDialog: $('#new-task-dialog'),
  newTaskForm: $('#new-task-form'),
  newTaskError: $('#new-task-error'),
  closeNewTask: $('#close-new-task'),
  cancelNewTask: $('#cancel-new-task'),
  createTaskButton: $('#create-task-button'),
  modelChoice: $('#model-choice'),
  reasoningChoice: $('#reasoning-choice'),
  modelNote: $('#model-note'),
  workspaceRoots: $('#workspace-roots'),
  reviewDialog: $('#review-dialog'),
  reviewForm: $('#review-form'),
  reviewError: $('#review-error'),
  closeReview: $('#close-review'),
  cancelReview: $('#cancel-review'),
  confirmStopDialog: $('#confirm-stop-dialog'),
  confirmStopForm: $('#confirm-stop-form'),
  confirmStopError: $('#confirm-stop-error'),
  closeConfirmStop: $('#close-confirm-stop'),
  cancelConfirmStop: $('#cancel-confirm-stop'),
  modelsDialog: $('#models-dialog'),
  modelsContent: $('#models-content'),
  closeModels: $('#close-models'),
  toast: $('#toast')
};

const systemView = document.createElement('div');
systemView.className = 'system-view';
systemView.id = 'system-view';
systemView.hidden = true;
elements.main.appendChild(systemView);

const STATE_LABELS = {
  queued: 'Queued',
  running: 'Running',
  waiting_input: 'Waiting for input',
  waiting_stop: 'Waiting for stop',
  needs_review: 'Needs review',
  accepted: 'Accepted',
  cancelled: 'Cancelled',
  failed: 'Failed',
  expired: 'Expired',
  unknown: 'Unknown'
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
}

function stateLabel(value) {
  return STATE_LABELS[value] ?? value ?? 'Unknown';
}

function badge(value) {
  const safe = ['queued', 'running', 'waiting_input', 'waiting_stop', 'needs_review', 'accepted', 'cancelled', 'failed', 'expired', 'unknown'].includes(value) ? value : 'unknown';
  return `<span class="badge state-${safe}">${escapeHtml(stateLabel(value))}</span>`;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

function relativeTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return date.toLocaleDateString();
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatPricing(pricing) {
  if (!pricing || !pricing.known) return 'unknown';
  return `${pricing.inputPerMillion} / ${pricing.outputPerMillion} ${pricing.currency ?? ''} per 1M tokens`;
}

function errorText(error) {
  const code = error?.code ? `[${error.code}] ` : '';
  return `${code}${error?.message ?? 'Request failed'}`;
}

function newOperationId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function showToast(message, { error = false } = {}) {
  elements.toast.textContent = message;
  elements.toast.classList.toggle('is-error', error);
  elements.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { elements.toast.hidden = true; }, error ? 7000 : 4000);
}

function setHealth(kind, text) {
  elements.health.classList.toggle('is-ok', kind === 'ok');
  elements.health.classList.toggle('is-bad', kind === 'bad');
  elements.health.textContent = text;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/workbench/v1${path}`, {
    method,
    credentials: 'same-origin',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!response.ok) {
    const error = new Error(data?.error?.message ?? `Request failed (${response.status})`);
    error.code = data?.error?.code;
    error.details = data?.error?.details;
    error.status = response.status;
    throw error;
  }
  return data;
}

async function refreshHealth() {
  const health = await api('/health');
  state.health = health;
  const queue = health.queue ?? {};
  const active = queue.activeWorkers ?? 0;
  const max = queue.maxConcurrent ?? 0;
  setHealth('ok', `Gateway ready · ${active}/${max} workers`);
  return health;
}

async function loadModels() {
  const data = await api('/models');
  state.models = data.models ?? [];
  state.enabledModels = state.models.filter((model) => model.executorEnabled);
  if (elements.modelsDialog.open) renderModelsDialog();
  return state.models;
}

async function loadWorkspaces() {
  const data = await api('/workspaces');
  state.workspaces = data;
  elements.workspaceRoots.innerHTML = (data.roots ?? []).map((root) => `<option value="${escapeHtml(root)}"></option>`).join('');
  return data;
}

async function loadStatsQuotaConfig() {
  const [stats, quota, config] = await Promise.allSettled([
    api('/stats'),
    api('/quota'),
    api('/config')
  ]);
  if (stats.status === 'fulfilled') state.stats = stats.value;
  if (quota.status === 'fulfilled') state.quota = quota.value;
  if (config.status === 'fulfilled') state.config = config.value;
}

async function loadTasks() {
  const sequence = ++state.tasksSeq;
  const params = new URLSearchParams({ limit: '200', offset: '0' });
  if (state.stateFilter) params.set('state', state.stateFilter);
  const data = await api(`/tasks?${params.toString()}`);
  if (sequence !== state.tasksSeq) return;
  const signature = JSON.stringify((data.tasks ?? []).map((task) => [
    task.id, task.revision, task.state, task.title, task.updatedAt, task.attemptCount
  ]));
  state.tasks = data.tasks ?? [];
  state.total = data.total ?? 0;
  if (signature !== state.tasksSignature) {
    state.tasksSignature = signature;
    renderTaskList();
  }
}

async function loadSelected(id = state.selectedId, { silent = false } = {}) {
  if (!id) {
    state.taskView = null;
    state.events = [];
    state.attempts = [];
    state.reviews = [];
    state.selectedSignature = '';
    renderTask();
    renderInspector();
    return;
  }
  const sequence = ++state.selectedSeq;
  const encoded = encodeURIComponent(id);
  const results = await Promise.allSettled([
    api(`/tasks/${encoded}`),
    api(`/tasks/${encoded}/events?limit=500`),
    api(`/tasks/${encoded}/attempts`),
    api(`/tasks/${encoded}/reviews`)
  ]);
  if (sequence !== state.selectedSeq || id !== state.selectedId) return;
  if (results[0].status === 'rejected') {
    const error = results[0].reason;
    if (error.status === 404) {
      state.selectedId = null;
      state.taskView = null;
      renderTaskList();
      renderTask();
      renderInspector();
      if (!silent) showToast('That task is no longer available.', { error: true });
      return;
    }
    throw error;
  }
  const view = results[0].value;
  state.taskView = view;
  state.events = results[1].status === 'fulfilled' ? (results[1].value.events ?? []) : [];
  state.attempts = results[2].status === 'fulfilled' ? (results[2].value.attempts ?? []) : [];
  state.reviews = results[3].status === 'fulfilled' ? (results[3].value.reviews ?? []) : [];
  const stableView = {
    ...view,
    remainingSeconds: null,
    currentAttempt: view.currentAttempt ? { ...view.currentAttempt, heartbeatAt: null } : null
  };
  const signature = JSON.stringify([stableView, state.events, state.attempts, state.reviews]);
  if (signature !== state.selectedSignature) {
    state.selectedSignature = signature;
    renderTask();
    renderInspector();
  }
}

async function loadSystem({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - state.lastSystemRefresh < 4000) return;
  state.lastSystemRefresh = now;
  await Promise.allSettled([
    loadModels(),
    loadWorkspaces(),
    loadStatsQuotaConfig(),
    refreshHealth()
  ]);
  if (state.view === 'system') renderSystem();
}

function renderTaskList() {
  const query = elements.taskSearch.value.trim().toLowerCase();
  const visible = state.tasks.filter((task) => {
    if (!query) return true;
    return `${task.title ?? ''} ${task.id}`.toLowerCase().includes(query);
  });
  elements.taskCount.textContent = `${visible.length} of ${state.total} shown`;
  if (visible.length === 0) {
    elements.taskList.innerHTML = '<p class="muted task-list-empty">No tasks match this view.</p>';
    return;
  }
  elements.taskList.innerHTML = visible.map((task) => {
    const selected = task.id === state.selectedId ? ' is-selected' : '';
    const model = task.execution ? `${task.execution.executorId}/${task.execution.modelId}` : 'no model';
    return `<button class="task-item${selected}" type="button" role="listitem" data-task-id="${escapeHtml(task.id)}" aria-current="${selected ? 'true' : 'false'}">
      <span class="task-item-title">${escapeHtml(task.title)}</span>
      <span class="task-item-meta">${badge(task.state)}<span>${escapeHtml(model)}</span><span>${escapeHtml(relativeTime(task.updatedAt ?? task.createdAt))}</span></span>
      <span class="task-item-id">${escapeHtml(task.id)}</span>
    </button>`;
  }).join('');
}

function renderTask() {
  const view = state.taskView;
  if (state.view !== 'tasks') return;
  if (!view) {
    elements.emptyState.hidden = false;
    elements.taskView.hidden = true;
    return;
  }
  elements.emptyState.hidden = true;
  elements.taskView.hidden = false;
  const openDetails = new Set($$('details[data-key][open]', elements.taskView).map((item) => item.dataset.key));
  const allowed = new Set(view.allowedActions ?? []);
  const actions = [];
  if (allowed.has('cancel')) actions.push('<button class="button button-danger" type="button" data-action="cancel">Cancel task</button>');
  if (allowed.has('confirm_stop')) actions.push('<button class="button" type="button" data-action="confirm_stop">Confirm executor stopped</button>');
  if (allowed.has('rework')) actions.push('<button class="button" type="button" data-action="rework">Queue another attempt</button>');
  if (allowed.has('resume')) actions.push('<button class="button" type="button" data-action="resume">Resume with input</button>');
  if (allowed.has('accept')) actions.push('<button class="button button-primary" type="button" data-action="accept">Accept task</button>');
  if (view.state === 'needs_review') actions.push('<button class="button" type="button" data-action="review">Record review</button>');
  let actionHint = '';
  if (actions.length === 0) {
    if (view.state === 'waiting_stop') actionHint = 'Cancellation is waiting for confirmed stop evidence.';
    else if (['accepted', 'cancelled', 'failed', 'expired'].includes(view.state)) actionHint = 'This task is in a terminal state.';
    else actionHint = 'No manual action is available in this state.';
  } else if (view.state === 'needs_review') {
    actionHint = 'Acceptance needs a passed review, at least one passed command check, fresh evidence and a confirmed stop.';
  }
  const execution = view.execution ?? {};
  const checks = view.checks ?? [];
  const reviews = state.reviews ?? [];
  const events = state.events ?? [];
  const checkRows = checks.length === 0
    ? '<p class="muted">No command checks have run. Acceptance requires at least one passed command check.</p>'
    : `<div class="table-wrap"><table>
        <thead><tr><th>Check</th><th>Status</th><th>Exit</th><th>Duration</th><th>Recorded</th></tr></thead>
        <tbody>${checks.map((check) => `<tr>
          <td><strong>${escapeHtml(check.name)}</strong>${check.output ? `<details data-key="check-${escapeHtml(check.id)}"><summary>Output</summary><pre>${escapeHtml(check.output)}</pre></details>` : ''}</td>
          <td><span class="check-${escapeHtml(check.status)}">${escapeHtml(String(check.status ?? 'unknown').replaceAll('_', ' '))}</span></td>
          <td>${check.exitCode === null || check.exitCode === undefined ? '—' : escapeHtml(check.exitCode)}</td>
          <td>${escapeHtml(formatDuration(check.durationMs))}</td>
          <td title="${escapeHtml(formatTime(check.createdAt))}">${escapeHtml(formatTime(check.createdAt))}</td>
        </tr>`).join('')}</tbody>
      </table></div>`;
  const reviewRows = reviews.length === 0
    ? '<p class="muted">No review has been recorded for this task.</p>'
    : [...reviews].reverse().map((review) => {
      const verdict = review.verdict ?? 'unknown';
      const verdictClass = verdict === 'passed' ? 'state-accepted' : verdict === 'failed' ? 'state-failed' : 'state-needs_review';
      return `<div class="review review-${escapeHtml(verdict)}">
        <div class="review-head"><span class="badge ${verdictClass}">${escapeHtml(String(verdict).replaceAll('_', ' '))}</span><strong>${escapeHtml(review.reviewer)}</strong><span class="muted">${escapeHtml(formatTime(review.createdAt))}</span></div>
        <p class="review-summary">${escapeHtml(review.summary)}</p>
        <p class="review-meta">${review.independent ? 'Independent review' : 'Not marked independent'} · ${review.checks?.length ?? 0} recorded check result(s) · attempt ${escapeHtml(review.attemptId ?? '—')}</p>
      </div>`;
    }).join('');
  const eventRows = events.length === 0
    ? '<p class="muted">No events recorded yet.</p>'
    : [...events].reverse().slice(0, 250).map((event) => {
      const payload = event.payload ?? {};
      const hasPayload = Object.keys(payload).length > 0;
      return `<li class="event-item">
        <div class="event-top"><span class="event-type">${escapeHtml(event.type)}</span><span class="event-time" title="${escapeHtml(formatTime(event.createdAt))}">${escapeHtml(formatTime(event.createdAt))}</span><span class="muted">${escapeHtml(event.actor ?? 'system')}</span></div>
        ${hasPayload ? `<details class="event-payload" data-key="event-${escapeHtml(event.id)}"><summary>Payload</summary><pre>${escapeHtml(JSON.stringify(payload, null, 2))}</pre></details>` : ''}
      </li>`;
    }).join('');
  const resultSection = view.result || view.error
    ? `<section class="section"><div class="section-head"><h3>Reported result</h3></div>${view.error ? `<pre>${escapeHtml(JSON.stringify(view.error, null, 2))}</pre>` : ''}${view.result ? `<pre>${escapeHtml(JSON.stringify(view.result, null, 2))}</pre>` : ''}</section>`
    : '';
  elements.taskView.innerHTML = `
    <header class="task-header">
      <div>
        <h2>${escapeHtml(view.title)}</h2>
        <div class="task-subline">${badge(view.state)}<span>Revision ${escapeHtml(view.revision)}</span><span>${escapeHtml(execution.executorId ?? '—')} / ${escapeHtml(execution.modelId ?? '—')}</span><span>Updated ${escapeHtml(relativeTime(view.updatedAt))}</span></div>
      </div>
      <div class="task-header-actions">
        <button class="button button-quiet" type="button" data-action="copy-id">Copy ID</button>
        <button class="button button-quiet" type="button" data-action="export">Export JSON</button>
      </div>
    </header>
    ${renderStateRail(view)}
    <div class="action-bar">${actions.join('')}${actionHint ? `<span class="action-hint">${escapeHtml(actionHint)}</span>` : ''}</div>
    <section class="section"><div class="section-head"><h3>Objective</h3></div><p class="objective">${escapeHtml(view.objective)}</p></section>
    <dl class="fact-grid">
      <div class="fact"><dt>Workspace</dt><dd><code>${escapeHtml(view.workspace)}</code></dd></div>
      <div class="fact"><dt>Scope</dt><dd>${(view.scope ?? []).map((item) => `<code>${escapeHtml(item)}</code>`).join(' ')}</dd></div>
      <div class="fact"><dt>Selection</dt><dd>${escapeHtml(execution.executorId)} / ${escapeHtml(execution.connectionId)} / ${escapeHtml(execution.providerId)} / ${escapeHtml(execution.modelId)} / ${escapeHtml(execution.reasoningEffort)}</dd></div>
      <div class="fact"><dt>Attempts</dt><dd>${escapeHtml(view.attemptCount)} of ${escapeHtml(view.maxAttempts)}</dd></div>
      <div class="fact"><dt>Deadline</dt><dd>${escapeHtml(formatTime(view.deadlineAt))}${view.remainingSeconds !== undefined ? ` · ${escapeHtml(view.remainingSeconds)}s left` : ''}</dd></div>
      <div class="fact"><dt>Contract hash</dt><dd><code>${escapeHtml(String(view.contractHash ?? '').slice(0, 16))}…</code></dd></div>
      <div class="fact"><dt>Stop confirmed</dt><dd>${view.stopConfirmed ? 'Yes' : 'No'}</dd></div>
      <div class="fact"><dt>Agreement</dt><dd><code>${escapeHtml(view.agreementVersion ?? '—')}</code></dd></div>
    </dl>
    <section class="section"><div class="section-head"><h3>Command checks</h3><span class="meta">${checks.length} run(s)</span></div>${checkRows}</section>
    <section class="section"><div class="section-head"><h3>Reviews</h3><span class="meta">${reviews.length} record(s)</span></div>${reviewRows}</section>
    ${resultSection}
    <section class="section"><div class="section-head"><h3>Event history</h3><span class="meta">${events.length} event(s), newest first</span></div><ul class="event-list">${eventRows}</ul></section>
  `;
  for (const detail of $$('details[data-key]', elements.taskView)) {
    if (openDetails.has(detail.dataset.key)) detail.open = true;
  }
}

function renderStateRail(view) {
  const steps = [
    { key: 'queued', label: 'Queued' },
    { key: 'running', label: 'Running' },
    { key: 'needs_review', label: 'Needs review' },
    { key: 'accepted', label: 'Accepted' }
  ];
  const current = { queued: 0, running: 1, waiting_input: 1, waiting_stop: 1, unknown: 1, needs_review: 2, accepted: 3 }[view.state] ?? -1;
  const rail = steps.map((step, index) => {
    const className = index < current ? ' is-done' : index === current ? ' is-current' : '';
    return `<div class="rail-step${className}">${step.label}</div>`;
  }).join('');
  let note = '';
  if (['failed', 'cancelled', 'expired', 'unknown'].includes(view.state)) {
    note = `The run ended in ${stateLabel(view.state)}. Open the event history for the last recorded transition.`;
  } else if (view.state === 'waiting_input') {
    note = 'The worker is waiting for input. Resume the same attempt with the input it needs.';
  } else if (view.state === 'waiting_stop') {
    note = 'Cancellation is waiting for stop evidence from the executor.';
  } else if (view.state === 'needs_review') {
    note = 'The attempt stopped. Review the checks and record a verdict before acceptance.';
  }
  return `<div class="state-rail" aria-label="Task state">${rail}</div>${note ? `<p class="rail-note">${escapeHtml(note)}</p>` : ''}`;
}

function renderInspector() {
  const view = state.taskView;
  if (!view) {
    elements.inspectorTitle.textContent = 'Run ledger';
    elements.inspectorContent.innerHTML = '<p class="muted">Select a task to inspect attempts, artifacts and evidence.</p>';
    return;
  }
  elements.inspectorTitle.textContent = 'Run ledger';
  const attempt = view.currentAttempt;
  const attempts = state.attempts ?? [];
  const attemptBlock = attempt ? `<dl class="kv">
    <dt>State</dt><dd>${escapeHtml(stateLabel(attempt.state))}</dd>
    <dt>Number</dt><dd>${escapeHtml(attempt.number)}</dd>
    <dt>Attempt ID</dt><dd><code>${escapeHtml(attempt.id)}</code></dd>
    <dt>External ID</dt><dd>${escapeHtml(attempt.externalId ?? '—')}</dd>
    <dt>Session</dt><dd>${escapeHtml(attempt.sessionId ?? '—')}</dd>
    <dt>Started</dt><dd>${escapeHtml(formatTime(attempt.startedAt))}</dd>
    <dt>Heartbeat</dt><dd>${escapeHtml(formatTime(attempt.heartbeatAt))}</dd>
    <dt>Ended</dt><dd>${escapeHtml(formatTime(attempt.endedAt))}</dd>
  </dl>${attempt.error ? `<pre>${escapeHtml(JSON.stringify(attempt.error, null, 2))}</pre>` : ''}` : '<p class="muted">No attempt has started.</p>';
  const stopBlock = view.stop
    ? `<p class="${view.stopConfirmed ? 'check-passed' : 'check-unknown'}">${view.stopConfirmed ? 'Stop confirmed' : 'Stop not confirmed'}</p><pre>${escapeHtml(JSON.stringify(view.stop, null, 2))}</pre>`
    : '<p class="muted">No stop evidence has been recorded.</p>';
  const artifacts = view.artifacts ?? [];
  const artifactBlock = artifacts.length === 0
    ? '<p class="muted">No artifacts recorded for the current attempt.</p>'
    : artifacts.map((artifact) => `<div class="artifact"><strong>${escapeHtml(artifact.name ?? 'artifact')}</strong><br><code>${escapeHtml(artifact.path ?? '—')}</code><br>${escapeHtml(formatBytes(artifact.size))} · sha256 <code>${escapeHtml(String(artifact.sha256 ?? '').slice(0, 16))}…</code></div>`).join('');
  const history = attempts.length === 0
    ? '<p class="muted">No attempt history.</p>'
    : [...attempts].reverse().map((item) => `<div class="attempt">
        <div class="attempt-head"><strong>Attempt ${escapeHtml(item.number)}</strong>${badge(item.state)}<span class="attempt-id">${escapeHtml(item.id)}</span></div>
        <p class="muted">${escapeHtml(formatTime(item.startedAt))} → ${escapeHtml(formatTime(item.endedAt))}</p>
        ${item.error ? `<p class="check-failed">${escapeHtml(item.error.code ?? 'ERROR')}: ${escapeHtml(item.error.message ?? '')}</p>` : ''}
      </div>`).join('');
  elements.inspectorContent.innerHTML = `
    <h3>Current attempt</h3>${attemptBlock}
    <h3>Stop evidence</h3>${stopBlock}
    <h3>Artifacts</h3>${artifactBlock}
    <h3>Attempt history</h3>${history}
  `;
}

function renderSystem() {
  const stats = state.stats;
  const quota = state.quota;
  const config = state.config?.config;
  const health = state.health;
  const taskTotal = stats?.tasks?.total ?? 0;
  const running = stats?.tasks?.byState?.running ?? 0;
  const review = stats?.tasks?.byState?.needs_review ?? 0;
  const acceptance = stats?.acceptance;
  const acceptanceText = acceptance?.rate === null || acceptance?.rate === undefined
    ? 'No terminal sample'
    : `${(acceptance.rate * 100).toFixed(1)}%`;
  const quotaRows = (quota?.sources ?? []).length === 0
    ? '<p class="muted">No quota adapter is configured. Unknown values stay null, never zero.</p>'
    : `<div class="table-wrap"><table><thead><tr><th>Executor</th><th>Known</th><th>Remaining</th><th>Note</th></tr></thead><tbody>${(quota?.sources ?? []).map((source) => `<tr><td>${escapeHtml(source.executorId)}</td><td>${source.known ? 'Yes' : 'No'}</td><td>${source.known ? `${escapeHtml(source.remaining)} ${escapeHtml(source.unit ?? '')}` : 'Unknown'}</td><td>${escapeHtml(source.note ?? '')}</td></tr>`).join('')}</tbody></table></div>`;
  const modelRows = state.models.length === 0
    ? '<p class="muted">No models are configured.</p>'
    : `<div class="table-wrap"><table class="model-table"><thead><tr><th>Executor</th><th>Model</th><th>Reasoning</th><th>Pricing</th><th>Status</th></tr></thead><tbody>${state.models.map((model) => `<tr><td>${escapeHtml(model.executorId)}<br><span class="muted">${escapeHtml(model.executorType ?? '')}</span></td><td>${escapeHtml(model.label)}<br><code>${escapeHtml(model.modelId)}</code></td><td>${escapeHtml((model.reasoningEfforts ?? []).join(', ') || 'any')}</td><td>${escapeHtml(formatPricing(model.pricing))}</td><td>${model.executorEnabled ? 'Enabled' : 'Disabled'}</td></tr>`).join('')}</tbody></table></div>`;
  const workspaceRows = (state.workspaces?.roots ?? []).map((root) => `<li><code>${escapeHtml(root)}</code></li>`).join('') || '<li class="muted">No workspace roots configured.</li>';
  systemView.innerHTML = `
    <div><h2>System</h2><p class="muted">Local gateway state. Unknown quota and unknown pricing stay visibly unknown.</p></div>
    <div class="stat-grid">
      <div class="stat"><span class="stat-label">Tasks</span><span class="stat-value">${escapeHtml(taskTotal)}</span></div>
      <div class="stat"><span class="stat-label">Running now</span><span class="stat-value">${escapeHtml(running)}</span></div>
      <div class="stat"><span class="stat-label">Awaiting review</span><span class="stat-value">${escapeHtml(review)}</span></div>
      <div class="stat"><span class="stat-label">Acceptance rate</span><span class="stat-value">${escapeHtml(acceptanceText)}</span><span class="muted">n=${escapeHtml(acceptance?.sampleSize ?? 0)}</span></div>
    </div>
    <section class="system-block"><h3>Quota</h3>${quotaRows}<p class="muted">Aggregate: ${quota?.known ? `${escapeHtml(quota.remaining)} ${escapeHtml(quota.unit ?? '')}` : 'unknown'}${quota?.note ? ` · ${escapeHtml(quota.note)}` : ''}</p></section>
    <section class="system-block"><h3>Models</h3>${modelRows}</section>
    <section class="system-block"><h3>Workspaces</h3><ul>${workspaceRows}</ul>${(state.workspaces?.taskWorkspaces ?? []).length ? `<p class="muted">Task workspaces: ${(state.workspaces.taskWorkspaces ?? []).map((item) => `<code>${escapeHtml(item)}</code>`).join(' ')}</p>` : ''}</section>
    <section class="system-block"><h3>Gateway</h3><dl class="kv">
      <dt>Instance</dt><dd><code>${escapeHtml(health?.instanceId ?? '—')}</code></dd>
      <dt>Version</dt><dd>${escapeHtml(health?.version ?? '—')}</dd>
      <dt>Uptime</dt><dd>${escapeHtml(health?.uptimeSeconds ?? '—')} s</dd>
      <dt>Database</dt><dd>${escapeHtml(health?.database ?? '—')}</dd>
      <dt>Data directory</dt><dd><code>${escapeHtml(config?.dataDir ?? '—')}</code></dd>
      <dt>Max concurrent</dt><dd>${escapeHtml(config?.maxConcurrent ?? '—')}</dd>
      <dt>Node</dt><dd>${escapeHtml(config?.platform?.node ?? '—')}</dd>
      <dt>Platform</dt><dd>${escapeHtml(config?.platform ? `${config.platform.platform}/${config.platform.arch}` : '—')}</dd>
    </dl></section>
  `;
}

function renderModelsDialog() {
  const rows = state.models.length === 0
    ? '<p class="muted">No models are configured.</p>'
    : `<div class="table-wrap"><table><thead><tr><th>Executor</th><th>Model</th><th>Reasoning</th><th>Pricing</th><th>Status</th></tr></thead><tbody>${state.models.map((model) => `<tr><td>${escapeHtml(model.executorId)}<br><span class="muted">${escapeHtml(model.executorType ?? '')}</span></td><td>${escapeHtml(model.label)}<br><code>${escapeHtml(model.modelId)}</code></td><td>${escapeHtml((model.reasoningEfforts ?? []).join(', ') || 'any')}</td><td>${escapeHtml(formatPricing(model.pricing))}${model.pricing?.notes ? `<br><span class="muted">${escapeHtml(model.pricing.notes)}</span>` : ''}</td><td>${model.executorEnabled ? 'Enabled' : 'Disabled'}</td></tr>`).join('')}</tbody></table></div>`;
  elements.modelsContent.innerHTML = `<p class="muted">Pricing marked unknown is not free. Selecting a model never selects a default for you.</p>${rows}`;
}

function populateModelChoices() {
  const enabled = state.enabledModels;
  if (enabled.length === 0) {
    elements.modelChoice.innerHTML = '<option value="">No enabled models configured</option>';
    elements.modelChoice.disabled = true;
    elements.createTaskButton.disabled = true;
    elements.modelNote.textContent = 'No enabled models are available. Configure an executor and model in wbx.config.json.';
    elements.modelNote.className = 'model-note is-unknown';
    elements.reasoningChoice.innerHTML = '<option value="">No reasoning choices</option>';
    elements.reasoningChoice.disabled = true;
    return;
  }
  elements.modelChoice.disabled = false;
  elements.modelChoice.innerHTML = '<option value="">Choose a model…</option>' + enabled.map((model, index) => {
    const pricing = model.pricing?.known ? formatPricing(model.pricing) : 'pricing unknown';
    return `<option value="${index}">${escapeHtml(model.label)} [${escapeHtml(model.executorId)}/${escapeHtml(model.modelId)}] (${escapeHtml(pricing)})</option>`;
  }).join('');
  elements.reasoningChoice.innerHTML = '<option value="">Choose reasoning…</option>';
  elements.reasoningChoice.disabled = true;
  elements.createTaskButton.disabled = true;
  elements.modelNote.textContent = 'Choose a model to see its pricing and reasoning choices.';
  elements.modelNote.className = 'model-note';
}

function onModelChoiceChange() {
  const index = Number(elements.modelChoice.value);
  const model = Number.isInteger(index) && elements.modelChoice.value !== '' ? state.enabledModels[index] : null;
  if (!model) {
    elements.reasoningChoice.innerHTML = '<option value="">Choose reasoning…</option>';
    elements.reasoningChoice.disabled = true;
    elements.createTaskButton.disabled = true;
    elements.modelNote.textContent = 'No model selected.';
    elements.modelNote.className = 'model-note';
    return;
  }
  const efforts = model.reasoningEfforts?.length ? model.reasoningEfforts : ['default'];
  elements.reasoningChoice.disabled = false;
  elements.reasoningChoice.innerHTML = '<option value="">Choose reasoning…</option>' + efforts.map((effort) => `<option value="${escapeHtml(effort)}">${escapeHtml(effort)}</option>`).join('');
  const pricing = model.pricing?.known ? formatPricing(model.pricing) : 'unknown (not free)';
  elements.modelNote.textContent = `${model.label} | ${model.executorId}/${model.modelId} | pricing: ${pricing}${model.pricing?.notes ? ` | ${model.pricing.notes}` : ''}`;
  elements.modelNote.className = `model-note ${model.pricing?.known ? 'is-known' : 'is-unknown'}`;
  elements.createTaskButton.disabled = true;
}

function openNewTaskDialog() {
  elements.newTaskForm.reset();
  elements.newTaskError.hidden = true;
  populateModelChoices();
  elements.newTaskDialog.showModal();
  $('input[name="title"]', elements.newTaskForm).focus();
}

function openReviewDialog() {
  const view = state.taskView;
  if (!view) return;
  if (view.state !== 'needs_review') {
    showToast('Reviews are available when the task is awaiting review.', { error: true });
    return;
  }
  elements.reviewForm.reset();
  elements.reviewError.hidden = true;
  elements.reviewDialog.showModal();
}

function openConfirmStopDialog() {
  const view = state.taskView;
  if (!view) return;
  if (!(view.allowedActions ?? []).includes('confirm_stop')) {
    showToast('Stop confirmation is not available for this task state.', { error: true });
    return;
  }
  elements.confirmStopForm.reset();
  elements.confirmStopError.hidden = true;
  elements.confirmStopDialog.showModal();
}

function openModelsDialog() {
  renderModelsDialog();
  elements.modelsDialog.showModal();
}

function showFormError(element, error) {
  element.textContent = errorText(error);
  element.hidden = false;
}

async function refreshAfterChange(message) {
  await loadTasks();
  if (state.selectedId) await loadSelected(state.selectedId, { silent: true });
  if (message) showToast(message);
}

async function performAction(action) {
  const view = state.taskView;
  if (!view) return;
  const payload = {
    operationId: newOperationId(),
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt?.id ?? null
  };
  if (action === 'cancel') {
    const reason = window.prompt('Reason for cancellation:', 'cancelled_by_user');
    if (reason === null) return;
    payload.reason = reason || 'cancelled_by_user';
  } else if (action === 'rework') {
    const reason = window.prompt('Why is another attempt needed?', 'rework_requested');
    if (reason === null) return;
    payload.reason = reason || 'rework_requested';
  } else if (action === 'resume') {
    const input = window.prompt('Input to resume this task:', '');
    if (input === null) return;
    payload.input = input;
  } else if (action === 'accept') {
    if (!window.confirm('Accept this task? This requires a passed review, passed checks, fresh evidence and a confirmed stop.')) return;
  } else {
    return;
  }
  try {
    await api(`/tasks/${encodeURIComponent(view.id)}/${action}`, { method: 'POST', body: payload });
    await refreshAfterChange(`Task ${action} request recorded.`);
  } catch (error) {
    showToast(errorText(error), { error: true });
  }
}

async function copyTaskId() {
  const id = state.taskView?.id;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    showToast('Task ID copied.');
  } catch {
    showToast(`Task ID: ${id}`);
  }
}

function exportTask() {
  const id = state.taskView?.id;
  if (!id) return;
  const link = document.createElement('a');
  link.href = `/workbench/v1/tasks/${encodeURIComponent(id)}/export`;
  link.download = `wbx-${id}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function setView(view) {
  state.view = view;
  elements.tabTasks.classList.toggle('is-active', view === 'tasks');
  elements.tabSystem.classList.toggle('is-active', view === 'system');
  elements.layout.classList.toggle('is-system', view === 'system');
  if (view === 'system') {
    elements.emptyState.hidden = true;
    elements.taskView.hidden = true;
    systemView.hidden = false;
    renderSystem();
    loadSystem({ force: true }).catch((error) => showToast(errorText(error), { error: true }));
  } else {
    systemView.hidden = true;
    if (state.taskView) {
      elements.emptyState.hidden = true;
      elements.taskView.hidden = false;
      renderTask();
      renderInspector();
    } else {
      elements.emptyState.hidden = false;
      elements.taskView.hidden = true;
      renderInspector();
    }
  }
}

function showAuthFailure(error) {
  setHealth('bad', 'Session required');
  if (error?.status === 401) {
    elements.emptyState.hidden = false;
    elements.taskView.hidden = true;
    systemView.hidden = true;
    elements.emptyState.innerHTML = `
      <p class="empty-kicker">Local session required</p>
      <h2>Open the workbench from the URL printed by wbx serve.</h2>
      <p>The gateway sets an HttpOnly session cookie when the page is loaded from its local address. If the server restarted, reload the page. API clients can use Authorization: Bearer with the token printed at startup.</p>
    `;
  }
}

async function initialize() {
  bindEvents();
  try {
    await Promise.all([refreshHealth(), loadModels(), loadWorkspaces()]);
    await loadTasks();
    if (state.tasks.length > 0) {
      state.selectedId = state.tasks[0].id;
      await loadSelected(state.selectedId);
    } else {
      renderTask();
      renderInspector();
    }
    await loadStatsQuotaConfig();
  } catch (error) {
    if (error.status === 401) showAuthFailure(error);
    else {
      setHealth('bad', 'Gateway unreachable');
      showToast(errorText(error), { error: true });
    }
  }
  setInterval(poll, 2000);
}

async function poll() {
  if (state.refreshing || document.visibilityState !== 'visible') return;
  state.refreshing = true;
  try {
    await refreshHealth();
    if (state.view === 'tasks') {
      await loadTasks();
      if (state.selectedId) await loadSelected(state.selectedId, { silent: true });
    } else {
      await loadSystem();
    }
  } catch (error) {
    if (error.status === 401) showAuthFailure(error);
    else setHealth('bad', 'Gateway unreachable');
  } finally {
    state.refreshing = false;
  }
}

function bindEvents() {
  elements.refreshButton.addEventListener('click', async () => {
    try {
      await Promise.all([refreshHealth(), loadTasks(), state.selectedId ? loadSelected(state.selectedId, { silent: true }) : Promise.resolve(), loadSystem({ force: true })]);
      showToast('Workbench refreshed.');
    } catch (error) {
      if (error.status === 401) showAuthFailure(error);
      else showToast(errorText(error), { error: true });
    }
  });
  elements.tabTasks.addEventListener('click', () => setView('tasks'));
  elements.tabSystem.addEventListener('click', () => setView('system'));
  elements.stateFilter.addEventListener('change', () => {
    state.stateFilter = elements.stateFilter.value;
    loadTasks().catch((error) => showToast(errorText(error), { error: true }));
  });
  elements.taskSearch.addEventListener('input', renderTaskList);
  elements.taskList.addEventListener('click', (event) => {
    const item = event.target.closest('[data-task-id]');
    if (!item) return;
    state.selectedId = item.dataset.taskId;
    state.selectedSignature = '';
    renderTaskList();
    loadSelected(state.selectedId).catch((error) => showToast(errorText(error), { error: true }));
  });
  elements.taskView.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'copy-id') copyTaskId();
    else if (action === 'export') exportTask();
    else if (action === 'review') openReviewDialog();
    else if (action === 'confirm_stop') openConfirmStopDialog();
    else performAction(action);
  });
  elements.newTaskButton.addEventListener('click', openNewTaskDialog);
  elements.closeNewTask.addEventListener('click', () => elements.newTaskDialog.close());
  elements.cancelNewTask.addEventListener('click', () => elements.newTaskDialog.close());
  elements.modelChoice.addEventListener('change', onModelChoiceChange);
  elements.reasoningChoice.addEventListener('change', () => {
    elements.createTaskButton.disabled = !elements.modelChoice.value || !elements.reasoningChoice.value;
  });
  elements.newTaskForm.addEventListener('submit', createTaskFromForm);
  elements.closeReview.addEventListener('click', () => elements.reviewDialog.close());
  elements.cancelReview.addEventListener('click', () => elements.reviewDialog.close());
  elements.reviewForm.addEventListener('submit', createReviewFromForm);
  elements.closeConfirmStop.addEventListener('click', () => elements.confirmStopDialog.close());
  elements.cancelConfirmStop.addEventListener('click', () => elements.confirmStopDialog.close());
  elements.confirmStopForm.addEventListener('submit', confirmStopFromForm);
  elements.closeModels.addEventListener('click', () => elements.modelsDialog.close());
}

async function createTaskFromForm(event) {
  event.preventDefault();
  elements.newTaskError.hidden = true;
  const form = elements.newTaskForm;
  if (!form.reportValidity()) return;
  const index = Number(elements.modelChoice.value);
  const model = Number.isInteger(index) && elements.modelChoice.value !== '' ? state.enabledModels[index] : null;
  if (!model) {
    showFormError(elements.newTaskError, new Error('Choose a model explicitly.'));
    return;
  }
  let checks;
  try {
    checks = JSON.parse(form.elements.checksJson.value || '[]');
    if (!Array.isArray(checks)) throw new Error('Checks JSON must be an array.');
  } catch (error) {
    showFormError(elements.newTaskError, new Error(`Checks JSON: ${error.message}`));
    return;
  }
  const scope = form.elements.scope.value.split(',').map((item) => item.trim()).filter(Boolean);
  if (scope.length === 0) {
    showFormError(elements.newTaskError, new Error('Scope needs at least one relative path.'));
    return;
  }
  const planId = form.elements.planId.value.trim();
  const sessionId = form.elements.sessionId.value.trim();
  if (model.executorType === 'dsh' && (!planId || !sessionId)) {
    showFormError(elements.newTaskError, new Error('DSH tasks require a plan ID, a plan revision and a DSH session ID.'));
    return;
  }
  const collaboration = {};
  if (planId) {
    collaboration.planId = planId;
    collaboration.expectedPlanRevision = Number(form.elements.planRevision.value || 0);
  }
  if (sessionId) collaboration.sessionId = sessionId;
  const contract = {
    title: form.elements.title.value.trim(),
    objective: form.elements.objective.value.trim(),
    workspace: form.elements.workspace.value.trim(),
    scope,
    checks,
    timeoutSeconds: Number(form.elements.timeoutSeconds.value),
    maxAttempts: Number(form.elements.maxAttempts.value),
    execution: {
      executorId: model.executorId,
      connectionId: model.connectionId,
      providerId: model.providerId,
      modelId: model.modelId,
      reasoningEffort: elements.reasoningChoice.value
    },
    ...(Object.keys(collaboration).length > 0 ? { collaboration } : {})
  };
  elements.createTaskButton.disabled = true;
  try {
    const view = await api('/tasks', {
      method: 'POST',
      body: { operationId: newOperationId(), contract }
    });
    elements.newTaskDialog.close();
    state.selectedId = view.id;
    state.selectedSignature = '';
    await loadTasks();
    await loadSelected(view.id);
    setView('tasks');
    showToast('Task created and queued.');
  } catch (error) {
    showFormError(elements.newTaskError, error);
  } finally {
    elements.createTaskButton.disabled = false;
  }
}

async function createReviewFromForm(event) {
  event.preventDefault();
  elements.reviewError.hidden = true;
  const view = state.taskView;
  if (!view) return;
  const form = elements.reviewForm;
  if (!form.reportValidity()) return;
  const payload = {
    operationId: newOperationId(),
    expectedRevision: view.revision,
    expectedAttemptId: view.currentAttempt?.id ?? null,
    verdict: form.elements.verdict.value,
    summary: form.elements.summary.value.trim(),
    reviewer: form.elements.reviewer.value.trim(),
    independent: form.elements.independent.checked
  };
  try {
    await api(`/tasks/${encodeURIComponent(view.id)}/reviews`, { method: 'POST', body: payload });
    elements.reviewDialog.close();
    await refreshAfterChange('Review recorded.');
  } catch (error) {
    showFormError(elements.reviewError, error);
  }
}

async function confirmStopFromForm(event) {
  event.preventDefault();
  elements.confirmStopError.hidden = true;
  const view = state.taskView;
  if (!view) return;
  const form = elements.confirmStopForm;
  if (!form.reportValidity()) return;
  const payload = {
    attemptId: view.currentAttempt?.id ?? null,
    stopEvidence: {
      confirmed: true,
      source: 'not_running',
      at: new Date().toISOString(),
      note: form.elements.note.value.trim(),
      actor: 'user'
    }
  };
  try {
    await api(`/tasks/${encodeURIComponent(view.id)}/confirm-stop`, { method: 'POST', body: payload });
    elements.confirmStopDialog.close();
    await refreshAfterChange('Executor stop confirmed.');
  } catch (error) {
    showFormError(elements.confirmStopError, error);
  }
}

initialize();
