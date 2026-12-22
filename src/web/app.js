const API_BASE = '/workbench/v1';
const HTML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });

const STATE_LABELS = Object.freeze({
  queued: 'Queued',
  running: 'Running',
  waiting_input: 'Waiting for input',
  waiting_stop: 'Waiting for stop',
  unknown: 'Outcome unknown',
  needs_review: 'Needs review',
  accepted: 'Accepted',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired'
});

const STATUS_TONES = Object.freeze({
  queued: '',
  running: 'info',
  waiting_input: 'info',
  waiting_stop: 'warn',
  unknown: 'warn',
  needs_review: 'info',
  accepted: 'good',
  failed: 'bad',
  cancelled: '',
  expired: '',
  pending: 'info',
  passed: 'good',
  manual_required: 'warn',
  manual_review: 'info',
  checker_error: 'bad',
  skipped: '',
  completed: 'good'
});

const ACTION_LABELS = Object.freeze({
  cancel: 'Cancel task',
  confirm_stop: 'Confirm stop',
  rework: 'Rework task',
  resume: 'Resume with input',
  accept: 'Accept task'
});

const PAGE_SIZE_DEFAULT = 20;

const elements = {
  layout: document.getElementById('main'),
  tabs: [...document.querySelectorAll('.tab')],
  tabTasks: document.getElementById('tab-tasks'),
  tabSystem: document.getElementById('tab-system'),
  health: document.getElementById('health'),
  versionLabel: document.getElementById('version-label'),
  streamStatus: document.getElementById('stream-status'),
  refreshButton: document.getElementById('refresh-button'),
  forgetToken: document.getElementById('forget-token'),
  globalBanner: document.getElementById('global-banner'),
  bannerMessage: document.getElementById('banner-message'),
  bannerRetry: document.getElementById('banner-retry'),
  readonlyBanner: document.getElementById('readonly-banner'),
  taskSidebar: document.getElementById('task-sidebar'),
  taskCount: document.getElementById('task-count'),
  newTaskButton: document.getElementById('new-task-button'),
  stateFilter: document.getElementById('state-filter'),
  executorFilter: document.getElementById('executor-filter'),
  taskSearch: document.getElementById('task-search'),
  taskList: document.getElementById('task-list'),
  prevPage: document.getElementById('prev-page'),
  nextPage: document.getElementById('next-page'),
  pageStatus: document.getElementById('page-status'),
  pageSize: document.getElementById('page-size'),
  detail: document.getElementById('detail'),
  authGate: document.getElementById('auth-gate'),
  authTitle: document.getElementById('auth-title'),
  authError: document.getElementById('auth-error'),
  authForm: document.getElementById('auth-form'),
  authToken: document.getElementById('auth-token'),
  authSubmit: document.getElementById('auth-submit'),
  retrySession: document.getElementById('retry-session'),
  emptyState: document.getElementById('empty-state'),
  taskView: document.getElementById('task-view'),
  systemView: document.getElementById('system-view'),
  inspector: document.getElementById('inspector'),
  inspectorContent: document.getElementById('inspector-content'),
  copyIdButton: document.getElementById('copy-id-button'),
  newTaskDialog: document.getElementById('new-task-dialog'),
  newTaskForm: document.getElementById('new-task-form'),
  newTaskError: document.getElementById('new-task-error'),
  closeNewTask: document.getElementById('close-new-task'),
  cancelNewTask: document.getElementById('cancel-new-task'),
  createTaskButton: document.getElementById('create-task-button'),
  taskTitle: document.getElementById('task-title'),
  taskObjective: document.getElementById('task-objective'),
  workspacePreset: document.getElementById('workspace-preset'),
  taskWorkspace: document.getElementById('task-workspace'),
  taskScope: document.getElementById('task-scope'),
  modelChoice: document.getElementById('model-choice'),
  reasoningChoice: document.getElementById('reasoning-choice'),
  modelNote: document.getElementById('model-note'),
  modelConfirmPanel: document.getElementById('model-confirm-panel'),
  selectedModelBadge: document.getElementById('selected-model-badge'),
  selectedModelSummary: document.getElementById('selected-model-summary'),
  selectedPriceDetail: document.getElementById('selected-price-detail'),
  priceWarning: document.getElementById('price-warning'),
  confirmSelection: document.getElementById('confirm-selection'),
  confirmLabel: document.getElementById('confirm-label'),
  catalogFromForm: document.getElementById('catalog-from-form'),
  taskMaxAttempts: document.getElementById('task-max-attempts'),
  taskTimeout: document.getElementById('task-timeout'),
  checkRows: document.getElementById('check-rows'),
  checksEmpty: document.getElementById('checks-empty'),
  addCheck: document.getElementById('add-check'),
  planId: document.getElementById('plan-id'),
  planRevision: document.getElementById('plan-revision'),
  sessionId: document.getElementById('session-id'),
  registerPlanButton: document.getElementById('register-plan-button'),
  planRegistrationNote: document.getElementById('plan-registration-note'),
  actionDialog: document.getElementById('action-dialog'),
  actionForm: document.getElementById('action-form'),
  actionTitle: document.getElementById('action-title'),
  actionDescription: document.getElementById('action-description'),
  actionInputLabel: document.getElementById('action-input-label'),
  actionInput: document.getElementById('action-input'),
  actionError: document.getElementById('action-error'),
  closeAction: document.getElementById('close-action'),
  cancelAction: document.getElementById('cancel-action'),
  actionSubmit: document.getElementById('action-submit'),
  reviewDialog: document.getElementById('review-dialog'),
  reviewForm: document.getElementById('review-form'),
  reviewError: document.getElementById('review-error'),
  reviewVerdict: document.getElementById('review-verdict'),
  reviewSummary: document.getElementById('review-summary'),
  reviewReviewer: document.getElementById('review-reviewer'),
  closeReview: document.getElementById('close-review'),
  cancelReview: document.getElementById('cancel-review'),
  submitReview: document.getElementById('submit-review'),
  confirmStopDialog: document.getElementById('confirm-stop-dialog'),
  confirmStopForm: document.getElementById('confirm-stop-form'),
  confirmStopError: document.getElementById('confirm-stop-error'),
  confirmStopNote: document.getElementById('confirm-stop-note'),
  closeConfirmStop: document.getElementById('close-confirm-stop'),
  cancelConfirmStop: document.getElementById('cancel-confirm-stop'),
  submitConfirmStop: document.getElementById('submit-confirm-stop'),
  acceptDialog: document.getElementById('accept-dialog'),
  acceptForm: document.getElementById('accept-form'),
  acceptError: document.getElementById('accept-error'),
  acceptChecklist: document.getElementById('accept-checklist'),
  acceptConfirm: document.getElementById('accept-confirm'),
  acceptSubmit: document.getElementById('accept-submit'),
  closeAccept: document.getElementById('close-accept'),
  cancelAccept: document.getElementById('cancel-accept'),
  modelsDialog: document.getElementById('models-dialog'),
  modelsContent: document.getElementById('models-content'),
  closeModels: document.getElementById('close-models'),
  closeModelsFooter: document.getElementById('close-models-footer'),
  toast: document.getElementById('toast')
};

const dialogs = [...document.querySelectorAll('dialog')];

function emptyDetail() {
  return {
    view: null,
    events: [],
    eventsError: null,
    attempts: [],
    attemptsError: null,
    reviews: [],
    reviewsError: null,
    loading: false,
    error: null,
    signature: ''
  };
}

const state = {
  view: 'tasks',
  connected: false,
  authBusy: false,
  creating: false,
  pollBusy: false,
  pollTimer: null,
  lastPollAt: 0,
  lastSystemAt: 0,
  gatewayBanner: '',
  readOnly: false,
  readOnlyKnown: false,
  auth: { mode: null, token: null, gate: false },
  tasks: { items: [], total: 0, loading: true, error: null, signature: '' },
  page: 1,
  pageSize: PAGE_SIZE_DEFAULT,
  filters: { state: '', executorId: '', search: '' },
  selectedId: null,
  detail: emptyDetail(),
  seq: { tasks: 0, detail: 0 },
  models: { data: null, loading: true, error: null, note: '' },
  workspaces: { data: null, loading: true, error: null },
  stats: { data: null, loading: true, error: null },
  quota: { data: null, loading: true, error: null },
  config: { data: null, loading: true, error: null },
  health: { data: null, loading: true, error: null },
  enabledModels: [],
  modelSelection: { key: null, reasoning: '' },
  checkCounter: 0,
  action: null,
  review: null,
  acceptReady: false,
  creatingTaskId: null,
  stream: {
    source: null,
    status: 'idle',
    cursor: 0,
    retryTimer: null,
    refreshTimer: null,
    retryAttempts: 0,
    lastEventAt: 0
  },
  dialogOpeners: new Map(),
  toastTimer: null,
  activeRequest: 0
};

/* ---------- read-only mode and task links ---------- */

function isReadOnlyPayload(data) {
  return data?.readOnly === true || data?.config?.server?.readOnly === true;
}

function rejectReadOnlyAction() {
  if (!state.readOnly) return false;
  showToast('Read-only mode: write actions are disabled.', { tone: 'error' });
  return true;
}

function syncReadOnlyFromConfig() {
  if (!state.config.data || typeof state.config.data !== 'object') return;
  const next = isReadOnlyPayload(state.config.data);
  const changed = !state.readOnlyKnown || state.readOnly !== next;
  state.readOnlyKnown = true;
  state.readOnly = next;
  document.body.classList.toggle('is-readonly', next);
  elements.readonlyBanner.hidden = !next;
  elements.newTaskButton.hidden = next;
  elements.newTaskButton.disabled = next || state.auth.gate;
  elements.createTaskButton.disabled = next || state.creating;
  elements.registerPlanButton.disabled = next;
  elements.planId.disabled = next;
  elements.planRevision.disabled = next;
  if (!next) return;
  closeAllDialogs();
  state.action = null;
  state.review = null;
  state.acceptReady = false;
  if (changed) {
    state.detail.signature = '';
    renderTaskList();
    renderTask();
    renderSystem();
  }
}

function requestedTaskIdFromLocation() {
  let taskId = '';
  try {
    taskId = new URLSearchParams(window.location.search).get('task')?.trim() ?? '';
  } catch {
    taskId = '';
  }
  if (!taskId && window.location.hash) {
    const raw = window.location.hash.replace(/^#/, '');
    try {
      if (raw.startsWith('task=')) taskId = decodeURIComponent(raw.slice(5)).trim();
      else if (raw.startsWith('task/')) taskId = decodeURIComponent(raw.slice(5)).trim();
      else if (raw.startsWith('tasks/')) taskId = decodeURIComponent(raw.slice(6)).trim();
      else if (raw.startsWith('/task/')) taskId = decodeURIComponent(raw.slice(6)).trim();
      else if (raw.startsWith('/tasks/')) taskId = decodeURIComponent(raw.slice(7)).trim();
      else {
        const hashParams = new URLSearchParams(raw.replace(/^[?#]/, ''));
        taskId = hashParams.get('task')?.trim() ?? '';
      }
    } catch {
      taskId = '';
    }
  }
  return taskId || null;
}

/* ---------- utilities ---------- */

class ApiError extends Error {
  constructor(message, { status = null, code = null, details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}

function errorText(error) {
  if (!error) return 'Unknown error.';
  if (error.status === 404 || error.status === 405 || error.status === 501) {
    return `Unsupported by this gateway (HTTP ${error.status}).`;
  }
  const parts = [];
  if (error.code) parts.push(error.code);
  if (error.message) parts.push(error.message);
  return parts.length ? parts.join(': ') : 'The request failed.';
}

function formatJson(value) {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  try {
    return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  } catch {
    return date.toISOString();
  }
}

function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '—';
  const total = Math.max(0, Math.floor(Number(seconds)));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function formatMs(milliseconds) {
  if (milliseconds === null || milliseconds === undefined || !Number.isFinite(Number(milliseconds))) return '—';
  const value = Number(milliseconds);
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(2)}s`;
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—';
  const value = Number(bytes);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatPercent(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : '—';
}

function shortId(value) {
  const text = String(value ?? '');
  return text.length > 16 ? `${text.slice(0, 14)}…` : text;
}

function humanStatus(value) {
  if (Object.hasOwn(STATE_LABELS, value)) return STATE_LABELS[value];
  const text = String(value ?? 'unknown');
  return text ? text.charAt(0).toUpperCase() + text.slice(1).replaceAll('_', ' ') : 'Unknown';
}

function statusTone(value) {
  return Object.hasOwn(STATUS_TONES, value) ? STATUS_TONES[value] : '';
}

function badgeHtml(text, tone = '') {
  return `<span class="badge"${tone ? ` data-tone="${escapeHtml(tone)}"` : ''}>${escapeHtml(text)}</span>`;
}

function statusBadge(value) {
  return badgeHtml(humanStatus(value), statusTone(value));
}

function pricingInfo(pricing) {
  if (!pricing || typeof pricing !== 'object' || pricing.known !== true) {
    return {
      kind: 'unknown',
      tone: 'warn',
      label: 'Unknown pricing',
      detail: 'Pricing is not verified by the gateway; unknown is not free.'
    };
  }
  const input = Number(pricing.inputPerMillion);
  const output = Number(pricing.outputPerMillion);
  const currency = typeof pricing.currency === 'string' && pricing.currency ? pricing.currency : 'USD';
  if (!Number.isFinite(input) || !Number.isFinite(output)) {
    return {
      kind: 'unknown',
      tone: 'warn',
      label: 'Unknown pricing',
      detail: `The gateway marked pricing as known but returned non-numeric ${currency} rates.`
    };
  }
  const detail = `${currency} ${input} input / ${output} output per 1M tokens`;
  if (input === 0 && output === 0) {
    return { kind: 'free', tone: 'good', label: 'Free', detail: `Verified zero price: ${detail}.` };
  }
  return { kind: 'paid', tone: 'info', label: 'Paid', detail };
}

function priceBadgeHtml(pricing) {
  const info = pricingInfo(pricing);
  return `<span class="badge price-badge" data-tone="${escapeHtml(info.tone)}">${escapeHtml(info.label)}</span>`;
}

function newOperationId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `ui-${Date.now()}-${Math.random().toString(16).slice(2, 12)}`;
}

function isModelEnabled(model) {
  return Boolean(model && typeof model === 'object' && model.executorEnabled !== false && model.enabled !== false);
}

function modelKey(model) {
  return JSON.stringify([model.executorId, model.connectionId, model.providerId, model.modelId]);
}

function safely(promise) {
  Promise.resolve(promise).catch((error) => {
    if (error?.status === 401) return;
    showToast(errorText(error), { tone: 'error' });
  });
}

function closestFromEvent(event, selector) {
  const target = event.target instanceof Element ? event.target : null;
  return target ? target.closest(selector) : null;
}

/* ---------- API ---------- */

async function errorFromResponse(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const info = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
  const code = info && typeof info.code === 'string' ? info.code : null;
  const message = info && typeof info.message === 'string'
    ? info.message
    : (text.slice(0, 300) || `Request failed with HTTP ${response.status}.`);
  return new ApiError(message, { status: response.status, code, details: info ? info.details : null });
}

async function httpFetch(path, { method = 'GET', body, headers = {}, auth = true } = {}) {
  const normalizedMethod = String(method ?? 'GET').toUpperCase();
  if (state.readOnly && normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') {
    throw new ApiError('Read-only mode: write requests are disabled in this workbench.', {
      status: 405,
      code: 'READ_ONLY_MODE'
    });
  }
  const finalHeaders = { Accept: 'application/json', ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (auth && state.auth.token) finalHeaders.Authorization = `Bearer ${state.auth.token}`;
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (cause) {
    const wrapped = new ApiError('Could not reach the local gateway. Ensure it is running and retry.', {
      status: null,
      code: 'NETWORK_ERROR'
    });
    wrapped.cause = cause;
    throw wrapped;
  }
  if (!response.ok) throw await errorFromResponse(response);
  return response;
}

async function api(path, { handleAuth = true, ...options } = {}) {
  try {
    const response = await httpFetch(path, options);
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError('The gateway returned a response that was not valid JSON.', {
        status: response.status,
        code: 'BAD_RESPONSE'
      });
    }
  } catch (error) {
    if (error.status === 401 && handleAuth) onAuthRequired();
    throw error;
  }
}

/* ---------- status, banners, dialogs, toast ---------- */

function setHealth(tone, text) {
  elements.health.dataset.state = tone;
  elements.health.textContent = text;
}

function setStreamStatus(status, message) {
  state.stream.status = status;
  elements.streamStatus.dataset.state = status;
  elements.streamStatus.textContent = message;
}

function showGatewayBanner(message) {
  state.gatewayBanner = message;
  elements.bannerMessage.textContent = message;
  elements.globalBanner.hidden = false;
}

function hideGatewayBanner() {
  state.gatewayBanner = '';
  elements.globalBanner.hidden = true;
}

function showToast(message, { tone = 'info' } = {}) {
  clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.dataset.tone = tone;
  elements.toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  elements.toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, tone === 'error' ? 6500 : 4200);
}

function clearFormError(target) {
  target.textContent = '';
  target.hidden = true;
}

function showFormError(target, error) {
  target.textContent = typeof error === 'string' ? error : errorText(error);
  target.hidden = false;
  target.focus();
}

function setButtonBusy(button, busy, busyText) {
  if (busy) {
    if (!Object.hasOwn(button.dataset, 'idleText')) button.dataset.idleText = button.textContent;
    button.textContent = busyText;
    button.disabled = true;
  } else {
    if (Object.hasOwn(button.dataset, 'idleText')) {
      button.textContent = button.dataset.idleText;
      delete button.dataset.idleText;
    }
    button.disabled = false;
  }
}

function openDialog(dialog, focusTarget) {
  if (!dialog.open) state.dialogOpeners.set(dialog, document.activeElement);
  if (!dialog.open) dialog.showModal();
  if (focusTarget) {
    requestAnimationFrame(() => {
      if (dialog.open && focusTarget.isConnected) focusTarget.focus();
    });
  }
}

function closeDialog(dialog) {
  if (dialog.open) dialog.close();
}

function closeAllDialogs() {
  for (const dialog of dialogs) {
    if (dialog.open) dialog.close();
  }
}

function captureFocusDescriptor(root) {
  const active = document.activeElement;
  if (!active || !root.contains(active)) return null;
  if (active.dataset.action) {
    return { action: active.dataset.action, panel: active.dataset.panel ?? '' };
  }
  if (active.dataset.focusKey) return { focusKey: active.dataset.focusKey };
  return null;
}

function restoreFocusDescriptor(root, descriptor) {
  if (!descriptor) return true;
  const candidates = root.querySelectorAll('[data-action], [data-focus-key]');
  for (const candidate of candidates) {
    if (descriptor.action) {
      if (candidate.dataset.action === descriptor.action && (candidate.dataset.panel ?? '') === descriptor.panel) {
        candidate.focus();
        return true;
      }
    } else if (candidate.dataset.focusKey === descriptor.focusKey) {
      candidate.focus();
      return true;
    }
  }
  return false;
}

/* ---------- auth ---------- */

function applyViewVisibility() {
  if (state.auth.gate) {
    elements.authGate.hidden = false;
    elements.emptyState.hidden = true;
    elements.taskView.hidden = true;
    elements.systemView.hidden = true;
    return;
  }
  elements.authGate.hidden = true;
  const taskMode = state.view === 'tasks';
  elements.emptyState.hidden = !taskMode || Boolean(state.selectedId);
  elements.taskView.hidden = !taskMode || !state.selectedId;
  elements.systemView.hidden = state.view !== 'system';
}

function setTabAvailability(enabled) {
  elements.tabTasks.disabled = !enabled;
  elements.tabSystem.disabled = !enabled;
  elements.newTaskButton.disabled = !enabled || state.readOnly;
  elements.newTaskButton.hidden = state.readOnly;
}

function showAuthGate(message, { focus = true } = {}) {
  state.auth.gate = true;
  state.connected = false;
  elements.layout.classList.add('is-auth');
  elements.forgetToken.hidden = true;
  elements.copyIdButton.disabled = true;
  setTabAvailability(false);
  if (message) {
    elements.authError.textContent = message;
    elements.authError.hidden = false;
  } else {
    clearFormError(elements.authError);
  }
  setStreamStatus('polling', 'Live updates paused');
  setHealth('required', 'Session required');
  applyViewVisibility();
  if (focus) requestAnimationFrame(() => elements.authTitle.focus());
}

function onAuthRequired() {
  if (state.auth.gate) return;
  stopStream();
  closeAllDialogs();
  state.auth.token = null;
  state.auth.mode = null;
  state.connected = false;
  elements.authToken.value = '';
  showAuthGate('Authentication is required. Reconnect the local session or enter a bearer token for this tab.');
}

async function probeCookieSession() {
  try {
    const response = await fetch(`${API_BASE}/tasks?limit=1`, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    const ok = response.ok;
    if (response.body) response.body.cancel().catch(() => {});
    return ok;
  } catch {
    return false;
  }
}

async function beginSession({ token = null } = {}) {
  if (state.authBusy) return false;
  state.authBusy = true;
  stopStream();
  try {
    const candidate = typeof token === 'string' && token.trim() ? token.trim() : null;
    state.auth.token = candidate;
    try {
      await api('/tasks?limit=1', { handleAuth: false });
    } catch (error) {
      state.auth.token = null;
      state.auth.mode = null;
      state.connected = false;
      if (error.status === 401) {
        elements.authToken.value = '';
        showAuthGate(candidate
          ? 'The bearer token was rejected (HTTP 401). Enter a different token or reconnect the local session.'
          : 'A local gateway session is required. Reconnect the local session or enter a bearer token.');
      } else {
        showAuthGate(`Local access could not be verified: ${errorText(error)}`);
        showGatewayBanner(errorText(error));
      }
      return false;
    }

    const cookieWorks = candidate ? await probeCookieSession() : true;
    state.auth.mode = candidate && !cookieWorks ? 'token' : 'session';
    state.auth.token = state.auth.mode === 'token' ? candidate : null;
    state.auth.gate = false;
    elements.authToken.value = '';
    clearFormError(elements.authError);
    elements.layout.classList.remove('is-auth');
    elements.authGate.hidden = true;
    elements.forgetToken.hidden = state.auth.mode !== 'token';
    setTabAvailability(true);
    state.connected = true;
    hideGatewayBanner();
    applyViewVisibility();

    await refreshAll({ initial: true });
    ensurePolling();
    connectStream();
    return state.connected;
  } finally {
    state.authBusy = false;
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const token = elements.authToken.value.trim();
  if (!token) {
    showFormError(elements.authError, 'Enter a bearer token, or use “Reconnect local session” when the gateway is open in this browser.');
    elements.authToken.focus();
    return;
  }
  clearFormError(elements.authError);
  const previousText = elements.authSubmit.textContent;
  elements.authSubmit.textContent = 'Connecting…';
  elements.authSubmit.disabled = true;
  elements.retrySession.disabled = true;
  try {
    await beginSession({ token });
  } finally {
    elements.authSubmit.textContent = previousText;
    elements.authSubmit.disabled = false;
    elements.retrySession.disabled = false;
  }
}

async function reconnectLocalSession() {
  if (state.authBusy) return false;
  clearFormError(elements.authError);
  elements.retrySession.disabled = true;
  elements.authSubmit.disabled = true;
  try {
    let response;
    try {
      response = await fetch('/', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'text/html' }
      });
    } catch (error) {
      throw new ApiError('Could not reach the local gateway. Ensure it is running and retry.', {
        status: null,
        code: 'NETWORK_ERROR'
      });
    }
    if (!response.ok) {
      throw new ApiError(`The local session request failed (HTTP ${response.status}).`, { status: response.status });
    }
    await response.text();
    return await beginSession();
  } catch (error) {
    if (error.status !== 401) {
      showFormError(elements.authError, `The local session could not be re-established: ${errorText(error)}`);
      showGatewayBanner(errorText(error));
    }
    return false;
  } finally {
    elements.retrySession.disabled = false;
    elements.authSubmit.disabled = false;
  }
}

async function handleForgetToken() {
  if (state.authBusy) return;
  elements.forgetToken.disabled = true;
  try {
    const connected = await beginSession();
    if (connected) {
      showToast('Token cleared from this tab; using the local gateway session.');
    } else if (!state.auth.gate) {
      showToast('Token cleared.', { tone: 'info' });
    }
  } finally {
    elements.forgetToken.disabled = false;
    elements.forgetToken.hidden = state.auth.mode !== 'token';
  }
}

/* ---------- polling and server-sent events ---------- */

function clearStreamRetry() {
  if (state.stream.retryTimer) {
    clearTimeout(state.stream.retryTimer);
    state.stream.retryTimer = null;
  }
}

function stopStream() {
  const source = state.stream.source;
  state.stream.source = null;
  if (source) source.close();
  clearStreamRetry();
  if (state.stream.refreshTimer) {
    clearTimeout(state.stream.refreshTimer);
    state.stream.refreshTimer = null;
  }
}

function scheduleStreamRefresh() {
  if (state.stream.refreshTimer) clearTimeout(state.stream.refreshTimer);
  state.stream.refreshTimer = setTimeout(() => {
    state.stream.refreshTimer = null;
    safely(refreshFromStream());
  }, 300);
}

function handleStreamEvent(event) {
  const cursor = Number(event.lastEventId);
  if (Number.isFinite(cursor) && cursor > state.stream.cursor) state.stream.cursor = cursor;
  state.stream.lastEventAt = Date.now();
  scheduleStreamRefresh();
}

function scheduleStreamReconnect() {
  if (!state.connected || state.auth.mode !== 'session') return;
  state.lastPollAt = 0;
  if (state.stream.retryTimer) return;
  state.stream.retryAttempts += 1;
  const exponent = Math.min(state.stream.retryAttempts - 1, 5);
  const base = Math.min(30000, 1000 * (2 ** exponent));
  const delay = base + Math.floor(Math.random() * Math.min(400, Math.max(1, base / 4)));
  setStreamStatus('reconnecting', `Live updates offline · polling every 5s · retry in ${Math.ceil(delay / 1000)}s`);
  state.stream.retryTimer = setTimeout(() => {
    state.stream.retryTimer = null;
    connectStream();
  }, delay);
}

function connectStream() {
  if (!state.connected) return;
  if (state.auth.mode !== 'session') {
    clearStreamRetry();
    setStreamStatus('polling', 'Polling every 5s · bearer-token mode has no local session stream');
    return;
  }
  if (typeof EventSource === 'undefined') {
    setStreamStatus('unsupported', 'Live stream unsupported by this browser · polling every 5s');
    return;
  }
  if (document.visibilityState !== 'visible') {
    setStreamStatus('polling', 'Live updates paused while tab is hidden');
    return;
  }
  if (state.stream.source) return;
  if (state.stream.retryTimer) return;
  let source;
  try {
    source = new EventSource(`${API_BASE}/events?after=${encodeURIComponent(state.stream.cursor)}`);
  } catch {
    setStreamStatus('unsupported', 'Live stream could not start · polling every 5s');
    state.lastPollAt = 0;
    return;
  }
  state.stream.source = source;
  setStreamStatus('connecting', 'Connecting live updates…');
  source.onopen = () => {
    if (state.stream.source !== source) return;
    state.stream.retryAttempts = 0;
    setStreamStatus('live', 'Live updates connected');
  };
  source.addEventListener('task-event', (event) => {
    if (state.stream.source !== source) return;
    handleStreamEvent(event);
  });
  source.onerror = () => {
    if (state.stream.source !== source) return;
    source.close();
    state.stream.source = null;
    scheduleStreamReconnect();
  };
}

async function refreshFromStream() {
  if (!state.connected) return;
  if (state.view === 'system') {
    await loadSystem({ force: true });
    return;
  }
  await Promise.all([
    loadHealth(),
    loadTasks({ silent: true }),
    state.selectedId ? loadTask(state.selectedId, { silent: true }) : Promise.resolve()
  ]);
}

function ensurePolling() {
  if (!state.pollTimer) state.pollTimer = setInterval(pollTick, 5000);
}

function pollTick() {
  if (!state.connected || state.pollBusy || document.visibilityState !== 'visible') return;
  const interval = state.stream.status === 'live' ? 30000 : 5000;
  if (Date.now() - state.lastPollAt < interval) return;
  safely(pollNow());
}

async function pollNow() {
  if (!state.connected || state.pollBusy) return;
  state.pollBusy = true;
  try {
    if (state.view === 'system') {
      await loadSystem({ force: true });
    } else {
      await Promise.all([
        loadHealth(),
        loadTasks({ silent: true }),
        state.selectedId ? loadTask(state.selectedId, { silent: true }) : Promise.resolve()
      ]);
    }
    state.lastPollAt = Date.now();
  } finally {
    state.pollBusy = false;
  }
}

/* ---------- system panels and loaders ---------- */

async function loadHealth() {
  state.health.loading = true;
  try {
    const data = await api('/health', { handleAuth: false });
    state.health.data = data;
    state.health.error = null;
    const version = data && typeof data === 'object' ? data.version : null;
    if (version) elements.versionLabel.textContent = `v${version}`;
    setHealth('ok', version ? `Gateway ready · v${version}` : 'Gateway ready');
    hideGatewayBanner();
  } catch (error) {
    state.health.error = error;
    setHealth('bad', error.status ? `Gateway error (${error.status})` : 'Gateway unreachable');
    showGatewayBanner(errorText(error));
  } finally {
    state.health.loading = false;
    if (state.view === 'system') renderSystem();
  }
}

async function loadModels() {
  state.models.loading = true;
  try {
    const data = await api('/models');
    state.models.data = Array.isArray(data?.models) ? data.models : [];
    state.models.note = typeof data?.note === 'string' ? data.note : '';
    state.models.error = null;
  } catch (error) {
    state.models.error = error;
  } finally {
    state.models.loading = false;
    refreshModelDependentUI();
    if (state.view === 'system') renderSystem();
  }
}

async function loadPanel(panelName, path) {
  const panel = state[panelName];
  panel.loading = true;
  try {
    const data = await api(path);
    panel.data = data;
    panel.error = null;
  } catch (error) {
    panel.error = error;
  } finally {
    panel.loading = false;
    if (panelName === 'config') syncReadOnlyFromConfig();
    if (panelName === 'workspaces') populateWorkspacePresets();
    if (state.view === 'system') renderSystem();
  }
}

async function refreshAll({ initial = false } = {}) {
  await Promise.all([
    loadHealth(),
    loadModels(),
    loadPanel('workspaces', '/workspaces'),
    loadPanel('stats', '/stats'),
    loadPanel('quota', '/quota'),
    loadPanel('config', '/config')
  ]);
  state.lastSystemAt = Date.now();
  await loadTasks({ silent: !initial });
  const linkedTaskId = requestedTaskIdFromLocation();
  if (linkedTaskId) {
    if (state.selectedId !== linkedTaskId) state.detail = { ...emptyDetail(), loading: true };
    state.selectedId = linkedTaskId;
  } else if (!state.selectedId && state.tasks.items.length) {
    state.selectedId = state.tasks.items[0].id;
    state.detail = { ...emptyDetail(), loading: true };
  }
  renderTaskList();
  if (state.selectedId) {
    await loadTask(state.selectedId, { silent: true });
  } else {
    renderTask();
    renderInspector();
  }
  if (state.view === 'system') renderSystem();
}

async function loadSystem({ force = true } = {}) {
  if (!force && Date.now() - state.lastSystemAt < 2000) {
    renderSystem();
    return;
  }
  if (state.view === 'system') {
    state.health.loading = true;
    state.models.loading = true;
    state.workspaces.loading = true;
    state.stats.loading = true;
    state.quota.loading = true;
    state.config.loading = true;
    renderSystem();
  }
  await Promise.all([
    loadHealth(),
    loadModels(),
    loadPanel('workspaces', '/workspaces'),
    loadPanel('stats', '/stats'),
    loadPanel('quota', '/quota'),
    loadPanel('config', '/config')
  ]);
  state.lastSystemAt = Date.now();
  if (state.view === 'system') renderSystem();
}

async function retryPanel(panelKey) {
  if (panelKey === 'health') await loadHealth();
  else if (panelKey === 'models') await loadModels();
  else if (panelKey === 'workspaces') await loadPanel('workspaces', '/workspaces');
  else if (panelKey === 'stats') await loadPanel('stats', '/stats');
  else if (panelKey === 'quota') await loadPanel('quota', '/quota');
  else if (panelKey === 'config') await loadPanel('config', '/config');
}

/* ---------- model selection and catalog ---------- */

function pricingLegendHtml() {
  return `<div class="catalog-legend">${badgeHtml('Free', 'good')}<span class="hint">verified zero input and output price</span>${badgeHtml('Paid', 'info')}<span class="hint">known non-zero price</span>${badgeHtml('Unknown pricing', 'warn')}<span class="hint">not verified, never presented as free</span></div>`;
}

function renderModelCatalog(models) {
  if (!Array.isArray(models) || models.length === 0) {
    return `${pricingLegendHtml()}<div class="inline-state"><strong>No models configured.</strong><span>The gateway returned an empty catalog.</span></div>`;
  }
  const rows = models.map((model) => {
    const pricing = pricingInfo(model.pricing);
    const modelId = model.modelId ?? model.id ?? '—';
    const label = model.label && model.label !== modelId ? `<span class="muted"> · ${escapeHtml(model.label)}</span>` : '';
    const executor = `${escapeHtml(model.executorId ?? '—')}${model.executorType ? `<br><span class="muted">type ${escapeHtml(model.executorType)}</span>` : ''}`;
    const identity = `<code>${escapeHtml(model.providerId ?? '—')}/${escapeHtml(modelId)}</code>${label}<br><span class="muted">connection ${escapeHtml(model.connectionId ?? '—')}</span>`;
    const efforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length
      ? `<div class="scope-list">${model.reasoningEfforts.map((effort) => `<span class="scope-chip">${escapeHtml(effort)}</span>`).join('')}</div>`
      : '<span class="muted">default</span>';
    const caps = Array.isArray(model.capabilities) && model.capabilities.length
      ? `<br><span class="muted">${escapeHtml(model.capabilities.join(', '))}</span>`
      : '';
    const enabled = isModelEnabled(model);
    const availability = enabled ? badgeHtml('Enabled', 'good') : badgeHtml('Disabled', 'warn');
    return `<tr>
      <td>${executor}</td>
      <td>${identity}${caps}</td>
      <td>${efforts}</td>
      <td>${priceBadgeHtml(model.pricing)}<br><span class="muted">${escapeHtml(pricing.detail)}</span></td>
      <td>${availability}</td>
    </tr>`;
  }).join('');
  const note = state.models.note
    ? `<p class="hint model-catalog-note">${escapeHtml(state.models.note)}</p>`
    : '<p class="hint model-catalog-note">Model selection is explicit. Pricing is reported by the gateway; unknown pricing is never shown as free.</p>';
  return `${note}${pricingLegendHtml()}
    <div class="table-wrap">
      <table>
        <thead><tr><th scope="col">Executor</th><th scope="col">Model</th><th scope="col">Reasoning</th><th scope="col">Price</th><th scope="col">Availability</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderModelsDialog() {
  if (!state.models.data && state.models.loading) {
    elements.modelsContent.innerHTML = '<p class="loading-line" role="status">Loading the model catalog…</p>';
    return;
  }
  if (!state.models.data && state.models.error) {
    elements.modelsContent.innerHTML = `<div class="inline-error" role="alert">${escapeHtml(errorText(state.models.error))}</div><button class="button button-small" type="button" data-action="retry-models-dialog">Retry catalog</button>`;
    return;
  }
  let html = renderModelCatalog(state.models.data ?? []);
  if (state.models.error) {
    html += `<div class="inline-warning" role="status">Refresh failed: ${escapeHtml(errorText(state.models.error))}</div>`;
  }
  elements.modelsContent.innerHTML = html;
}

function openModelsDialog() {
  renderModelsDialog();
  openDialog(elements.modelsDialog, elements.closeModels);
}

function populateExecutorFilter() {
  const current = state.filters.executorId;
  const ids = [];
  for (const model of Array.isArray(state.models.data) ? state.models.data : []) {
    if (typeof model.executorId === 'string' && model.executorId && !ids.includes(model.executorId)) ids.push(model.executorId);
  }
  if (current && !ids.includes(current)) ids.push(current);
  ids.sort((a, b) => a.localeCompare(b));
  elements.executorFilter.innerHTML = '<option value="">All executors</option>' + ids.map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`).join('');
  elements.executorFilter.value = current && ids.includes(current) ? current : '';
  if (current && !ids.includes(current)) state.filters.executorId = '';
}

function updateModelNote() {
  const enabledCount = state.enabledModels.length;
  const allCount = Array.isArray(state.models.data) ? state.models.data.length : 0;
  if (!state.models.data && state.models.loading) {
    elements.modelNote.textContent = 'Loading the configured model catalog…';
  } else if (!state.models.data && state.models.error) {
    elements.modelNote.textContent = `Model catalog unavailable: ${errorText(state.models.error)}`;
  } else if (allCount === 0) {
    elements.modelNote.textContent = 'The gateway returned an empty model catalog. Configure an executor and model before creating a task.';
  } else if (enabledCount === 0) {
    elements.modelNote.textContent = 'No enabled models are configured. Disabled catalog entries are hidden from this selector.';
  } else {
    const hidden = allCount - enabledCount;
    elements.modelNote.textContent = `${enabledCount} enabled model${enabledCount === 1 ? '' : 's'} available${hidden > 0 ? `; ${hidden} disabled entr${hidden === 1 ? 'y is' : 'ies are'} shown only in the catalog` : ''}. Selection is explicit.`;
  }
}

function findSelectedModel() {
  const raw = elements.modelChoice.value;
  if (raw === '') return null;
  const index = Number(raw);
  if (!Number.isInteger(index) || index < 0 || index >= state.enabledModels.length) return null;
  return state.enabledModels[index];
}

function populateReasoningChoices({ preserveReasoning = false } = {}) {
  const model = findSelectedModel();
  const previous = preserveReasoning ? state.modelSelection.reasoning : '';
  const efforts = model && Array.isArray(model.reasoningEfforts)
    ? model.reasoningEfforts.filter((effort) => typeof effort === 'string' && effort)
    : [];
  const choices = efforts.length ? efforts : (model ? ['default'] : []);
  elements.reasoningChoice.innerHTML = '<option value="">Select reasoning effort…</option>' + choices.map((effort) => `<option value="${escapeHtml(effort)}">${escapeHtml(effort)}</option>`).join('');
  elements.reasoningChoice.disabled = !model || choices.length === 0;
  if (model && previous && choices.includes(previous)) {
    elements.reasoningChoice.value = previous;
  } else {
    elements.reasoningChoice.value = '';
  }
  state.modelSelection.reasoning = elements.reasoningChoice.value;
}

function updateModelConfirmation() {
  const model = findSelectedModel();
  const reasoning = elements.reasoningChoice.value;
  if (!model) {
    elements.modelConfirmPanel.hidden = true;
    elements.confirmSelection.checked = false;
    elements.confirmSelection.disabled = true;
    updateCreateButtonState();
    return;
  }
  const pricing = pricingInfo(model.pricing);
  elements.modelConfirmPanel.hidden = false;
  elements.selectedModelBadge.className = 'badge price-badge';
  elements.selectedModelBadge.dataset.tone = pricing.tone;
  elements.selectedModelBadge.textContent = pricing.label;
  const summary = [
    ['Executor', model.executorId],
    ['Connection', model.connectionId],
    ['Provider / model', `${model.providerId ?? '—'} / ${model.modelId ?? model.id ?? '—'}`],
    ['Reasoning', reasoning || 'Not selected']
  ];
  elements.selectedModelSummary.innerHTML = summary.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`).join('');
  elements.selectedPriceDetail.textContent = pricing.detail;
  elements.priceWarning.hidden = pricing.kind === 'free';
  elements.priceWarning.textContent = pricing.kind === 'unknown'
    ? 'Pricing is unknown. Unknown is not treated as free; verify provider billing before continuing.'
    : (pricing.kind === 'paid' ? 'This is a paid model. Provider billing may apply at the listed rates.' : '');
  const hasReasoning = Boolean(reasoning);
  elements.confirmSelection.disabled = !hasReasoning || state.creating;
  if (!hasReasoning) elements.confirmSelection.checked = false;
  elements.confirmLabel.textContent = hasReasoning
    ? `I reviewed ${model.executorId} / ${model.modelId ?? model.id ?? '—'} and its ${pricing.label.toLowerCase()} pricing (${pricing.detail}), and want to create this task.`
    : 'Choose a reasoning effort before confirming the model selection.';
  updateCreateButtonState();
}

function populateModelChoices({ reset = false } = {}) {
  const all = Array.isArray(state.models.data) ? state.models.data : [];
  state.enabledModels = all.filter(isModelEnabled);
  const previousKey = reset ? null : state.modelSelection.key;
  let placeholder = 'Select a model…';
  if (!state.models.data && state.models.loading) placeholder = 'Loading models…';
  else if (!state.models.data && state.models.error) placeholder = 'Model catalog unavailable';
  else if (state.enabledModels.length === 0) placeholder = 'No enabled models configured';
  elements.modelChoice.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` + state.enabledModels.map((model, index) => {
    const pricing = pricingInfo(model.pricing);
    const modelId = model.modelId ?? model.id ?? 'model';
    const text = `${model.executorId ?? 'executor'} · ${model.providerId ?? 'provider'}/${modelId} — ${pricing.label}`;
    return `<option value="${index}">${escapeHtml(text)}</option>`;
  }).join('');
  elements.modelChoice.disabled = state.enabledModels.length === 0;
  state.modelSelection.key = null;
  if (previousKey) {
    const index = state.enabledModels.findIndex((model) => modelKey(model) === previousKey);
    if (index >= 0) {
      elements.modelChoice.value = String(index);
      state.modelSelection.key = previousKey;
    } else {
      elements.modelChoice.value = '';
      state.modelSelection.reasoning = '';
    }
  } else {
    elements.modelChoice.value = '';
    state.modelSelection.reasoning = '';
  }
  populateReasoningChoices({ preserveReasoning: Boolean(previousKey) });
  updateModelNote();
  updateModelConfirmation();
}

function refreshModelDependentUI() {
  populateExecutorFilter();
  populateModelChoices({ reset: false });
  if (elements.modelsDialog.open) renderModelsDialog();
}

/* ---------- workspaces ---------- */

function populateWorkspacePresets() {
  const select = elements.workspacePreset;
  const previous = select.value;
  const data = state.workspaces.data;
  const values = [];
  if (data && typeof data === 'object') {
    for (const value of Array.isArray(data.roots) ? data.roots : []) {
      if (typeof value === 'string' && value && !values.includes(value)) values.push(value);
    }
    for (const value of Array.isArray(data.taskWorkspaces) ? data.taskWorkspaces : []) {
      if (typeof value === 'string' && value && !values.includes(value)) values.push(value);
    }
  }
  const placeholder = values.length ? 'Choose a known path…' : 'No known workspaces — enter a path';
  select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` + values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join('');
  select.disabled = values.length === 0;
  select.value = values.includes(previous) ? previous : '';
}

/* ---------- tasks list ---------- */

function syncFilterControls() {
  elements.stateFilter.value = state.filters.state;
  elements.executorFilter.value = state.filters.executorId;
  elements.taskSearch.value = state.filters.search;
  elements.pageSize.value = String(state.pageSize);
}

function resetTaskFilters() {
  state.filters = { state: '', executorId: '', search: '' };
  state.page = 1;
  syncFilterControls();
}

function filterTasks(items) {
  const query = state.filters.search.trim().toLowerCase();
  if (!query) return items;
  return items.filter((task) => {
    const title = String(task.title ?? '').toLowerCase();
    const id = String(task.id ?? '').toLowerCase();
    return title.includes(query) || id.includes(query);
  });
}

async function loadTasks({ silent = false } = {}) {
  const seq = ++state.seq.tasks;
  if (!silent) {
    state.tasks.loading = true;
    state.tasks.error = null;
    renderTaskList();
  }
  const params = new URLSearchParams();
  if (state.filters.state) params.set('state', state.filters.state);
  if (state.filters.executorId) params.set('executorId', state.filters.executorId);
  params.set('limit', String(state.pageSize));
  params.set('offset', String((state.page - 1) * state.pageSize));
  try {
    const data = await api(`/tasks?${params.toString()}`);
    if (seq !== state.seq.tasks) return;
    state.tasks.items = Array.isArray(data?.tasks) ? data.tasks : [];
    state.tasks.total = Number(data?.total) || 0;
    state.tasks.error = null;
    state.tasks.loading = false;
    const totalPages = Math.max(1, Math.ceil(state.tasks.total / state.pageSize));
    if (state.page > totalPages && state.tasks.total > 0) {
      state.page = totalPages;
      queueMicrotask(() => safely(loadTasks({ silent: true })));
    }
  } catch (error) {
    if (seq !== state.seq.tasks) return;
    state.tasks.loading = false;
    if (error.status !== 401) state.tasks.error = error;
  }
  if (seq === state.seq.tasks) renderTaskList();
}

function renderTaskList() {
  if (state.auth.gate) return;
  const list = elements.taskList;
  const scrollTop = list.scrollTop;
  const descriptor = captureFocusDescriptor(list);
  const activeInList = Boolean(document.activeElement && list.contains(document.activeElement));
  const items = state.tasks.items;
  const filtered = filterTasks(items);
  const taskError = state.tasks.error;
  const searchActive = Boolean(state.filters.search.trim());
  const serverFilterActive = Boolean(state.filters.state || state.filters.executorId);
  const signature = JSON.stringify({
    items: items.map((task) => [task.id, task.title, task.state, task.revision, task.updatedAt, task.attemptCount, task.maxAttempts, task.execution?.executorId, task.execution?.modelId]),
    total: state.tasks.total,
    loading: state.tasks.loading,
    error: taskError ? errorText(taskError) : null,
    selectedId: state.selectedId,
    search: state.filters.search,
    stateFilter: state.filters.state,
    executorFilter: state.filters.executorId,
    page: state.page,
    pageSize: state.pageSize
  });
  if (signature === state.tasks.signature) return;
  state.tasks.signature = signature;
  list.setAttribute('aria-busy', state.tasks.loading ? 'true' : 'false');

  let countText;
  if (state.tasks.loading && items.length === 0) countText = 'Loading tasks…';
  else if (taskError && items.length === 0) countText = 'Task list unavailable';
  else if (searchActive) countText = `${filtered.length} of ${items.length} on this page · ${state.tasks.total} total`;
  else countText = `${items.length} on this page · ${state.tasks.total} total`;
  elements.taskCount.textContent = countText;

  const totalPages = Math.max(1, Math.ceil(state.tasks.total / state.pageSize));
  elements.pageStatus.textContent = `Page ${Math.min(state.page, totalPages)} of ${totalPages}${state.tasks.total ? ` · ${state.tasks.total} matching` : ''}`;
  elements.prevPage.disabled = state.tasks.loading || state.page <= 1;
  elements.nextPage.disabled = state.tasks.loading || state.tasks.total === 0 || state.page >= totalPages;

  let html = '';
  if (state.tasks.loading && items.length === 0) {
    html = '<p class="loading-line" role="status">Loading tasks…</p>';
  } else if (taskError && items.length === 0) {
    html = `<div class="inline-error" role="alert"><strong>Task list unavailable.</strong> ${escapeHtml(errorText(taskError))} <button class="button button-small" type="button" data-action="retry-tasks">Retry</button></div>`;
  } else if (taskError) {
    html += `<div class="inline-warning" role="status">Refresh failed: ${escapeHtml(errorText(taskError))} <button class="button button-small" type="button" data-action="retry-tasks">Retry</button></div>`;
  }

  if (items.length > 0) {
    if (filtered.length === 0) {
      html += `<div class="empty-list">No task on this page matches <strong>${escapeHtml(state.filters.search.trim())}</strong>. <button class="button button-small" type="button" data-action="clear-search">Clear search</button></div>`;
    } else {
      html += filtered.map((task) => {
        const selected = task.id === state.selectedId;
        const id = escapeHtml(task.id);
        const execution = task.execution && typeof task.execution === 'object' ? task.execution : {};
        const title = escapeHtml(task.title || '(untitled task)');
        const stateName = escapeHtml(humanStatus(task.state));
        const tone = statusTone(task.state);
        return `<div class="task-entry" role="listitem">
          <button class="task-item" type="button" data-task-id="${id}" aria-current="${selected ? 'true' : 'false'}">
            <span class="task-item-top">
              <span class="task-title">${title}</span>
              <span class="badge"${tone ? ` data-tone="${tone}"` : ''}>${stateName}</span>
            </span>
            <span class="task-item-meta">
              <span class="task-id" title="${id}">${escapeHtml(shortId(task.id))}</span>
              <span>rev ${escapeHtml(task.revision ?? 0)}</span>
              <span>${escapeHtml(execution.executorId ?? 'unknown executor')}</span>
            </span>
            <span class="task-facts">
              <span>${escapeHtml(execution.modelId ?? 'unknown model')}</span>
              <span>${escapeHtml(task.attemptCount ?? 0)}/${escapeHtml(task.maxAttempts ?? '—')} attempts</span>
              <span>updated ${escapeHtml(formatDate(task.updatedAt))}</span>
            </span>
          </button>
        </div>`;
      }).join('');
    }
  } else if (!state.tasks.loading && (!taskError || items.length > 0)) {
    if (serverFilterActive || searchActive) {
      html += `<div class="empty-list">No tasks match the current filters. <button class="button button-small" type="button" data-action="clear-filters">Clear filters</button></div>`;
    } else if (state.page > 1) {
      html += '<div class="empty-list">No tasks on this page. Go to the previous page.</div>';
    } else {
      html += '<div class="empty-list">No tasks yet. Create a task to get started.</div>';
    }
  }

  list.innerHTML = html;
  list.scrollTop = scrollTop;
  if (activeInList) {
    if (!restoreFocusDescriptor(list, descriptor)) {
      const first = list.querySelector('[data-task-id]');
      if (first) first.focus();
    }
  }
}

function pagerPage(value) {
  const totalPages = Math.max(1, Math.ceil(state.tasks.total / state.pageSize));
  return Math.min(Math.max(1, value), totalPages);
}

/* ---------- task detail ---------- */

function taskStateLabel(value) {
  return Object.hasOwn(STATE_LABELS, value) ? STATE_LABELS[value] : String(value ?? 'unknown');
}

function kvRow(label, valueHtml) {
  return `<div class="kv-row"><dt>${escapeHtml(label)}</dt><dd>${valueHtml}</dd></div>`;
}

function preBlock(value) {
  return `<pre><code>${escapeHtml(formatJson(value))}</code></pre>`;
}

function chipsHtml(values) {
  if (!Array.isArray(values) || values.length === 0) return '<span class="muted">—</span>';
  return `<div class="scope-list">${values.map((value) => `<span class="scope-chip">${escapeHtml(value)}</span>`).join('')}</div>`;
}

function briefError(error) {
  if (error === null || error === undefined) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const code = error.code ? `${error.code}: ` : '';
    const message = error.message ?? formatJson(error);
    return `${code}${message}`;
  }
  return String(error);
}

function renderPlannedChecks(definitions) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    return '<div class="inline-state"><strong>No command checks configured.</strong><span>This task can be reviewed, but acceptance needs at least one passed command check.</span></div>';
  }
  const rows = definitions.map((check) => {
    const args = Array.isArray(check.args) ? check.args : [];
    const command = `${check.executable ?? '—'} ${JSON.stringify(args)}`;
    const inputs = Array.isArray(check.inputs) && check.inputs.length
      ? `<div class="scope-list">${check.inputs.map((input) => `<span class="scope-chip">${escapeHtml(input)}</span>`).join('')}</div>`
      : '<span class="muted">changed files in scope</span>';
    return `<tr>
      <td>${escapeHtml(check.name ?? '—')}</td>
      <td><code>${escapeHtml(command)}</code></td>
      <td><code>${escapeHtml(check.cwd ?? '.')}</code></td>
      <td>${escapeHtml(formatDuration(check.timeoutSeconds))}</td>
      <td>${inputs}</td>
    </tr>`;
  }).join('');
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col">Name</th><th scope="col">Command</th><th scope="col">Directory</th><th scope="col">Timeout</th><th scope="col">Inputs</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function renderCheckRuns(checks) {
  if (!Array.isArray(checks) || checks.length === 0) {
    return '<div class="inline-state"><strong>No check runs recorded.</strong><span>Command checks appear after an attempt finishes and the executor stop is confirmed.</span></div>';
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Exit code</th><th scope="col">Duration</th><th scope="col">Recorded</th></tr></thead>
    <tbody>${checks.map((check) => `<tr>
      <td>${escapeHtml(check.name ?? '—')}</td>
      <td>${statusBadge(check.status)}</td>
      <td>${escapeHtml(check.exitCode ?? '—')}</td>
      <td>${escapeHtml(formatMs(check.durationMs))}</td>
      <td>${escapeHtml(formatDate(check.createdAt))}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function renderAttemptsSection() {
  if (state.detail.attemptsError) {
    return `<div class="inline-error" role="alert">${escapeHtml(errorText(state.detail.attemptsError))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div>`;
  }
  if (state.detail.attempts === null) {
    return '<p class="loading-line" role="status">Loading attempts…</p>';
  }
  const attempts = state.detail.attempts;
  if (!Array.isArray(attempts) || attempts.length === 0) {
    return '<div class="inline-state"><strong>No attempts recorded yet.</strong><span>Attempts appear after the scheduler dispatches this task.</span></div>';
  }
  return `<div class="card-list">${attempts.map((attempt) => {
    const key = escapeHtml(attempt.id ?? `${attempt.number ?? 'attempt'}`);
    return `<article class="data-card">
      <div class="data-card-head">
        <span class="data-card-title">Attempt ${escapeHtml(attempt.number ?? '—')}</span>
        ${statusBadge(attempt.state)}
      </div>
      <div class="data-card-meta">
        <span class="mono">${escapeHtml(attempt.id ?? '—')}</span>
        <span>started ${escapeHtml(formatDate(attempt.startedAt))}</span>
        <span>ended ${escapeHtml(formatDate(attempt.endedAt))}</span>
      </div>
      ${attempt.error ? `<p class="hint">Error: ${escapeHtml(briefError(attempt.error))}</p>` : ''}
      <details data-detail="attempt-${key}">
        <summary data-focus-key="summary-attempt-${key}">Attempt details</summary>
        ${preBlock(attempt)}
      </details>
    </article>`;
  }).join('')}</div>`;
}

function renderReviewsSection(view) {
  if (state.detail.reviewsError) {
    return `<div class="inline-error" role="alert">${escapeHtml(errorText(state.detail.reviewsError))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div>`;
  }
  if (state.detail.reviews === null) {
    return '<p class="loading-line" role="status">Loading reviews…</p>';
  }
  const reviews = state.detail.reviews;
  let html = '';
  if (view.latestReview && Array.isArray(reviews)) {
    const latest = view.latestReview;
    const matched = reviews.some((review) => review.id === latest.id);
    if (!matched) {
      html += `<div class="data-card">
        <div class="data-card-head"><span class="data-card-title">Latest review (summary)</span>${statusBadge(latest.verdict)}</div>
        <div class="data-card-meta"><span>${escapeHtml(latest.reviewer ?? '—')}</span><span>${escapeHtml(formatDate(latest.createdAt))}</span><span>${latest.independent ? 'Independent' : 'Not independent'}</span></div>
        <p class="objective hint">${escapeHtml(latest.summary ?? '')}</p>
      </div>`;
    }
  }
  if (!Array.isArray(reviews) || reviews.length === 0) {
    html += '<div class="inline-state"><strong>No reviews recorded yet.</strong><span>Automated checks record a review after checks finish; manual reviews are saved while the task needs review.</span></div>';
    return html;
  }
  html += `<div class="card-list">${reviews.map((review) => {
    const key = escapeHtml(review.id ?? 'review');
    return `<article class="data-card">
      <div class="data-card-head">
        <span class="data-card-title">Review ${review.independent ? 'independent' : 'non-independent'}</span>
        ${statusBadge(review.verdict)}
      </div>
      <div class="data-card-meta">
        <span>${escapeHtml(review.reviewer ?? '—')}</span>
        <span>${escapeHtml(formatDate(review.createdAt))}</span>
        <span class="mono">${escapeHtml(review.id ?? '—')}</span>
      </div>
      <p class="objective">${escapeHtml(review.summary ?? '')}</p>
      <details data-detail="review-${key}">
        <summary data-focus-key="summary-review-${key}">Review details</summary>
        ${preBlock(review)}
      </details>
    </article>`;
  }).join('')}</div>`;
  return html;
}

function renderEventsSection() {
  if (state.detail.eventsError) {
    return `<div class="inline-error" role="alert">${escapeHtml(errorText(state.detail.eventsError))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div>`;
  }
  if (state.detail.events === null) {
    return '<p class="loading-line" role="status">Loading events…</p>';
  }
  const events = state.detail.events;
  if (!Array.isArray(events) || events.length === 0) {
    return '<div class="inline-state"><strong>No events recorded.</strong><span>The gateway event log is empty for this task.</span></div>';
  }
  const ordered = [...events].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  const shown = ordered.slice(0, 100);
  const note = ordered.length > shown.length
    ? `<p class="section-note">Showing the newest ${shown.length} of ${ordered.length} events. Use Export JSON for the complete log.</p>`
    : '';
  return `${note}<div class="card-list">${shown.map((event) => {
    const key = escapeHtml(event.id ?? `${event.seq ?? 'event'}`);
    return `<article class="data-card">
      <div class="data-card-head">
        <span class="data-card-title">${escapeHtml(humanStatus(event.type))}</span>
        <span class="data-card-meta">#${escapeHtml(event.id ?? '—')} · ${escapeHtml(formatDate(event.createdAt))}</span>
      </div>
      <div class="data-card-meta">
        <span>seq ${escapeHtml(event.seq ?? '—')}</span>
        <span>actor ${escapeHtml(event.actor ?? '—')}</span>
        <span>attempt ${escapeHtml(event.attemptId ?? '—')}</span>
      </div>
      <details data-detail="event-${key}">
        <summary data-focus-key="summary-event-${key}">Event payload</summary>
        ${preBlock(event.payload ?? null)}
      </details>
    </article>`;
  }).join('')}</div>`;
}

function renderTaskDetail(view) {
  const allowed = Array.isArray(view.allowedActions) ? view.allowedActions.filter((name) => typeof name === 'string') : [];
  const knownAllowed = state.readOnly ? [] : allowed.filter((name) => Object.hasOwn(ACTION_LABELS, name));
  const unknownAllowed = state.readOnly ? [] : allowed.filter((name) => !Object.hasOwn(ACTION_LABELS, name));
  const execution = view.execution && typeof view.execution === 'object' ? view.execution : {};
  const executionText = [execution.executorId, execution.connectionId, execution.providerId && execution.modelId ? `${execution.providerId}/${execution.modelId}` : null, execution.reasoningEffort]
    .filter((value) => value !== null && value !== undefined && value !== '')
    .map(escapeHtml)
    .join(' · ');

  const facts = [
    ['Revision', escapeHtml(view.revision ?? '—')],
    ['State', statusBadge(view.state)],
    ['Contract hash', `<code>${escapeHtml(view.contractHash ?? '—')}</code>`],
    ['Attempts', `${escapeHtml(view.attemptCount ?? 0)} / ${escapeHtml(view.maxAttempts ?? '—')}`],
    ['Execution', executionText || '<span class="muted">—</span>'],
    ['Workspace', `<code>${escapeHtml(view.workspace ?? '—')}</code>`],
    ['Scope', chipsHtml(view.scope)],
    ['Timeout', escapeHtml(formatDuration(view.timeoutSeconds))],
    ['Stop confirmed', view.stopConfirmed ? badgeHtml('Confirmed', 'good') : badgeHtml('Not confirmed', 'warn')],
    ['Cancel requested', view.cancelRequested ? `${badgeHtml('Yes', 'warn')}${view.cancelReason ? ` <span class="muted">${escapeHtml(view.cancelReason)}</span>` : ''}` : badgeHtml('No')],
    ['Accepted review', view.acceptedReviewId ? `<code>${escapeHtml(view.acceptedReviewId)}</code>` : '<span class="muted">—</span>'],
    ['Created', escapeHtml(formatDate(view.createdAt))]
  ];
  if (view.updatedAt) facts.push(['Updated', escapeHtml(formatDate(view.updatedAt))]);
  if (view.startedAt) facts.push(['Started', escapeHtml(formatDate(view.startedAt))]);
  if (view.finishedAt) facts.push(['Finished', escapeHtml(formatDate(view.finishedAt))]);
  if (view.deadlineAt) facts.push(['Deadline', `${escapeHtml(formatDate(view.deadlineAt))}${view.remainingSeconds !== undefined && view.remainingSeconds !== null ? ` <span class="muted">(${escapeHtml(formatDuration(view.remainingSeconds))} remaining)</span>` : ''}`]);
  if (view.agreementVersion !== undefined && view.agreementVersion !== null) facts.push(['Agreement version', escapeHtml(view.agreementVersion)]);
  if (view.pendingStatus) facts.push(['Pending status', statusBadge(view.pendingStatus)]);

  const actionButtons = knownAllowed.map((name) => `<button class="button${name === 'accept' ? ' button-primary' : ''}${name === 'cancel' ? ' button-danger' : ''}" type="button" data-action="${escapeHtml(name)}">${escapeHtml(ACTION_LABELS[name])}</button>`).join('');
  const manualReviewButton = !state.readOnly && view.state === 'needs_review'
    ? '<button class="button" type="button" data-action="review">Record manual review</button>'
    : '';
  const unknownActions = unknownAllowed.length
    ? `<div class="unknown-actions">${unknownAllowed.map((name) => `<span>Gateway also allows <code>${escapeHtml(name)}</code>; this workbench has no control for that action.</span>`).join('')}</div>`
    : '';

  const objective = view.objective ? `<p class="objective">${escapeHtml(view.objective)}</p>` : '<p class="muted">No objective text was recorded.</p>';
  const errorBlock = view.error
    ? `<div class="inline-error" role="note"><strong>Task error:</strong> ${escapeHtml(briefError(view.error))}</div>`
    : '';
  const resultBlock = view.result !== null && view.result !== undefined
    ? `<details data-detail="task-result"><summary data-focus-key="summary-task-result">Task result</summary>${preBlock(view.result)}</details>`
    : '';
  const contractBlock = view.contract !== null && view.contract !== undefined
    ? `<details data-detail="contract"><summary data-focus-key="summary-contract">Full contract JSON</summary>${preBlock(view.contract)}</details>`
    : '<div class="inline-state"><strong>Contract payload not included.</strong><span>The gateway returned scope and hash fields without the full contract object.</span></div>';
  const collaborationBlock = view.collaboration && typeof view.collaboration === 'object'
    ? `<details data-detail="collaboration"><summary data-focus-key="summary-collaboration">Collaboration fields</summary>${preBlock(view.collaboration)}</details>`
    : '';

  return `<div class="task-detail">
    <header class="task-header">
      <div class="task-heading">
        <p class="eyebrow">Task detail</p>
        <h2 tabindex="-1" data-focus-key="task-heading">${escapeHtml(view.title || '(untitled task)')}</h2>
        <div class="task-heading-meta">
          ${statusBadge(view.state)}
          <span class="mono">${escapeHtml(view.id)}</span>
          <span>revision ${escapeHtml(view.revision ?? '—')}</span>
        </div>
      </div>
      <div class="detail-actions">
        <button class="button button-small" type="button" data-action="copy-id">Copy ID</button>
        <button class="button button-small" type="button" data-action="refresh-task">Refresh</button>
        <button class="button button-small" type="button" data-action="export">Export JSON</button>
      </div>
    </header>

    <section class="detail-section" aria-labelledby="objective-heading">
      <h3 id="objective-heading">Objective</h3>
      ${objective}
    </section>

    <section class="detail-section" aria-labelledby="facts-heading">
      <h3 id="facts-heading">Contract summary</h3>
      <dl class="fact-grid">${facts.map(([label, valueHtml]) => `<div class="fact"><dt>${escapeHtml(label)}</dt><dd>${valueHtml}</dd></div>`).join('')}</dl>
      ${errorBlock}
      ${resultBlock}
    </section>

    <section class="detail-section" aria-labelledby="actions-heading">
      <div class="section-head">
        <h3 id="actions-heading">Allowed actions</h3>
        <span class="hint">Gateway-reported for revision ${escapeHtml(view.revision ?? '—')}</span>
      </div>
      ${state.readOnly
        ? '<p class="section-note">Read-only / demo mode: task actions are disabled.</p>'
        : (knownAllowed.length || manualReviewButton
          ? `<div class="action-bar">${actionButtons}${manualReviewButton}</div>`
          : '<p class="section-note">No actions are available in the current state.</p>')}
      ${unknownActions}
      <p class="section-note">Action availability is revalidated by the gateway. Conflicts show the server error and refresh the task afterward.</p>
    </section>

    <section class="detail-section" aria-labelledby="planned-checks-heading">
      <div class="section-head">
        <h3 id="planned-checks-heading">Planned checks</h3>
        ${badgeHtml(`${Array.isArray(view.checkDefinitions) ? view.checkDefinitions.length : 0} configured`)}
      </div>
      ${renderPlannedChecks(view.checkDefinitions)}
    </section>

    <section class="detail-section" aria-labelledby="check-runs-heading">
      <div class="section-head">
        <h3 id="check-runs-heading">Check runs</h3>
        ${badgeHtml(`${Array.isArray(view.checks) ? view.checks.length : 0} recorded`)}
      </div>
      ${renderCheckRuns(view.checks)}
    </section>

    <section class="detail-section" aria-labelledby="attempts-heading">
      <h3 id="attempts-heading">Attempt history</h3>
      ${renderAttemptsSection()}
    </section>

    <section class="detail-section" aria-labelledby="reviews-heading">
      <h3 id="reviews-heading">Reviews</h3>
      ${renderReviewsSection(view)}
    </section>

    <section class="detail-section" aria-labelledby="events-heading">
      <h3 id="events-heading">Event log</h3>
      ${renderEventsSection()}
    </section>

    <section class="detail-section" aria-labelledby="contract-heading">
      <h3 id="contract-heading">Contract document</h3>
      <p class="section-note">The full contract is shown exactly as returned by the gateway, after escaping for safe display.</p>
      ${contractBlock}
      ${collaborationBlock}
    </section>
  </div>`;
}

function renderTask() {
  if (state.auth.gate || state.view !== 'tasks') return;
  applyViewVisibility();
  if (!state.selectedId) return;
  const view = state.detail.view;
  const descriptor = captureFocusDescriptor(elements.taskView);
  const openDetails = [...elements.taskView.querySelectorAll('details[open][data-detail]')].map((item) => item.dataset.detail);

  if (state.detail.loading && !view) {
    elements.taskView.innerHTML = '<div class="task-detail"><p class="loading-line" role="status">Loading task detail…</p></div>';
    return;
  }
  if (state.detail.error && !view) {
    elements.taskView.innerHTML = `<div class="task-detail"><div class="inline-error" role="alert"><strong>Task detail unavailable.</strong> ${escapeHtml(errorText(state.detail.error))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div></div>`;
    return;
  }
  if (!view) {
    elements.taskView.innerHTML = '<div class="task-detail"><p class="loading-line" role="status">Loading task detail…</p></div>';
    return;
  }

  const signature = JSON.stringify({
    view,
    events: state.detail.events,
    attempts: state.detail.attempts,
    reviews: state.detail.reviews,
    eventsError: state.detail.eventsError ? errorText(state.detail.eventsError) : null,
    attemptsError: state.detail.attemptsError ? errorText(state.detail.attemptsError) : null,
    reviewsError: state.detail.reviewsError ? errorText(state.detail.reviewsError) : null,
    staleError: state.detail.error ? errorText(state.detail.error) : null
  });
  if (signature === state.detail.signature) return;
  state.detail.signature = signature;

  let html = renderTaskDetail(view);
  if (state.detail.error) {
    html = `<div class="task-detail"><div class="inline-warning" role="status">Could not refresh task: ${escapeHtml(errorText(state.detail.error))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div>${html.replace('<div class="task-detail">', '')}`;
  }
  elements.taskView.innerHTML = html;
  for (const detail of elements.taskView.querySelectorAll('details[data-detail]')) {
    if (openDetails.includes(detail.dataset.detail)) detail.open = true;
  }
  if (descriptor && !restoreFocusDescriptor(elements.taskView, descriptor)) elements.detail.focus();
  applyViewVisibility();
}

function renderInspector() {
  if (state.auth.gate) {
    elements.copyIdButton.disabled = true;
    return;
  }
  elements.copyIdButton.disabled = !state.selectedId;
  const container = elements.inspectorContent;
  const descriptor = captureFocusDescriptor(container);
  const openDetails = [...container.querySelectorAll('details[open][data-inspector-detail]')].map((item) => item.dataset.inspectorDetail);

  if (!state.selectedId) {
    container.innerHTML = '<p class="muted">Select a task to inspect its current attempt, stop evidence, artifacts, and raw state.</p>';
    return;
  }
  const view = state.detail.view;
  if (state.detail.loading && !view) {
    container.innerHTML = '<p class="loading-line" role="status">Loading evidence…</p>';
    return;
  }
  if (state.detail.error && !view) {
    container.innerHTML = `<div class="inline-error" role="alert">${escapeHtml(errorText(state.detail.error))} <button class="button button-small" type="button" data-action="retry-detail">Retry</button></div>`;
    return;
  }
  if (!view) {
    container.innerHTML = '<p class="loading-line" role="status">Loading evidence…</p>';
    return;
  }

  const attempt = view.currentAttempt;
  const stop = view.stop;
  const artifacts = Array.isArray(view.artifacts) ? view.artifacts : [];
  let html = '';
  if (state.detail.error) {
    html += `<div class="inline-warning" role="status">Evidence could not refresh: ${escapeHtml(errorText(state.detail.error))}</div>`;
  }
  if (!attempt) {
    html += `<div class="inspector-block"><h3>Current attempt</h3><div class="inline-state"><strong>No attempt yet.</strong><span>The task is waiting for dispatch.</span></div></div>`;
  } else {
    html += `<section class="inspector-block" aria-labelledby="inspector-attempt-heading">
      <h3 id="inspector-attempt-heading">Current attempt</h3>
      <div class="data-card">
        <div class="data-card-head">
          <span class="data-card-title">Attempt ${escapeHtml(attempt.number ?? '—')}</span>
          ${statusBadge(attempt.state)}
        </div>
        <div class="data-card-meta">
          <span class="mono">${escapeHtml(attempt.id ?? '—')}</span>
          <span>started ${escapeHtml(formatDate(attempt.startedAt))}</span>
        </div>
        <div class="data-card-meta">
          <span>heartbeat ${escapeHtml(formatDate(attempt.heartbeatAt))}</span>
          <span>ended ${escapeHtml(formatDate(attempt.endedAt))}</span>
        </div>
        ${attempt.error ? `<p class="hint">Error: ${escapeHtml(briefError(attempt.error))}</p>` : ''}
      </div>
      ${attempt.result !== null && attempt.result !== undefined ? `<details data-inspector-detail="attempt-result"><summary>Attempt result</summary>${preBlock(attempt.result)}</details>` : ''}
    </section>`;
  }

  html += `<section class="inspector-block" aria-labelledby="inspector-stop-heading">
    <h3 id="inspector-stop-heading">Stop evidence</h3>
    ${stop !== null && stop !== undefined ? preBlock(stop) : '<p class="muted">No stop evidence recorded for this task.</p>'}
  </section>`;

  html += `<section class="inspector-block" aria-labelledby="inspector-artifacts-heading">
    <h3 id="inspector-artifacts-heading">Artifacts</h3>
    ${artifacts.length
      ? `<ul class="plain-list">${artifacts.map((artifact) => `<li><code>${escapeHtml(artifact.path ?? artifact.name ?? 'artifact')}</code>${artifact.size !== undefined ? ` <span class="muted">· ${escapeHtml(formatBytes(artifact.size))}</span>` : ''}${artifact.sha256 ? `<br><span class="muted mono">${escapeHtml(artifact.sha256.slice(0, 16))}…</span>` : ''}</li>`).join('')}</ul>`
      : '<p class="muted">No artifacts recorded for the current attempt.</p>'}
  </section>`;

  html += `<section class="inspector-block" aria-labelledby="inspector-raw-heading">
    <h3 id="inspector-raw-heading">Raw evidence</h3>
    ${attempt ? `<details data-inspector-detail="attempt"><summary>Raw current attempt</summary>${preBlock(attempt)}</details>` : ''}
    <details data-inspector-detail="view"><summary>Raw task view</summary>${preBlock(view)}</details>
  </section>`;

  container.innerHTML = html;
  for (const detail of container.querySelectorAll('details[data-inspector-detail]')) {
    if (openDetails.includes(detail.dataset.inspectorDetail)) detail.open = true;
  }
  if (descriptor && !restoreFocusDescriptor(container, descriptor)) elements.detail.focus();
}

/* ---------- task loading and selection ---------- */

async function loadTask(taskId, { silent = false } = {}) {
  const seq = ++state.seq.detail;
  if (!silent) {
    state.detail = { ...emptyDetail(), loading: true };
    renderTask();
    renderInspector();
  } else {
    state.detail.loading = true;
  }

  const encoded = encodeURIComponent(taskId);
  const [taskResult, eventsResult, attemptsResult, reviewsResult] = await Promise.allSettled([
    api(`/tasks/${encoded}`),
    api(`/tasks/${encoded}/events?limit=500`),
    api(`/tasks/${encoded}/attempts`),
    api(`/tasks/${encoded}/reviews`)
  ]);
  if (seq !== state.seq.detail || state.selectedId !== taskId) return;

  if (taskResult.status === 'rejected') {
    const error = taskResult.reason;
    state.detail.loading = false;
    if (error.status === 404) {
      state.detail = emptyDetail();
      state.selectedId = null;
      state.detail.signature = '';
      showToast('That task no longer exists. The task list was refreshed.', { tone: 'error' });
      safely(loadTasks({ silent: true }));
      renderTaskList();
      renderTask();
      renderInspector();
      return;
    }
    if (error.status !== 401) state.detail.error = error;
    renderTask();
    renderInspector();
    return;
  }

  state.detail.view = taskResult.value;
  state.detail.error = null;
  const collect = (result, key, errorKey) => {
    if (result.status === 'fulfilled') {
      const value = result.value;
      state.detail[key] = Array.isArray(value) ? value : (Array.isArray(value?.[key]) ? value[key] : []);
      state.detail[errorKey] = null;
    } else {
      state.detail[key] = null;
      state.detail[errorKey] = result.reason;
    }
  };
  collect(eventsResult, 'events', 'eventsError');
  collect(attemptsResult, 'attempts', 'attemptsError');
  collect(reviewsResult, 'reviews', 'reviewsError');
  state.detail.loading = false;
  renderTask();
  renderInspector();
}

function selectTask(taskId) {
  if (!taskId || state.auth.gate || state.selectedId === taskId) return;
  state.selectedId = taskId;
  state.detail = { ...emptyDetail(), loading: true };
  renderTaskList();
  renderTask();
  renderInspector();
  safely(loadTask(taskId, { silent: false }));
}

function retrySelectedTask() {
  if (!state.selectedId) return;
  if (state.detail.view && state.detail.view.id === state.selectedId) safely(loadTask(state.selectedId, { silent: true }));
  else safely(loadTask(state.selectedId, { silent: false }));
}

async function refreshAfterAction(taskId, successMessage) {
  closeAllDialogs();
  showToast(successMessage);
  state.lastSystemAt = 0;
  await Promise.all([
    loadHealth(),
    loadTasks({ silent: true }),
    state.selectedId ? loadTask(state.selectedId, { silent: true }) : Promise.resolve()
  ]);
  if (state.selectedId !== taskId) safely(loadTask(taskId, { silent: true }));
}

/* ---------- task actions ---------- */

function captureTaskForAction(view) {
  if (!view || !view.id) return null;
  return {
    viewId: view.id,
    revision: view.revision,
    attemptId: view.currentAttempt?.id ?? null
  };
}

function openActionDialog(kind, view) {
  if (rejectReadOnlyAction()) return;
  const base = captureTaskForAction(view);
  if (!base) return;
  const configs = {
    cancel: {
      title: 'Cancel task',
      description: 'Request cancellation. The gateway records a durable cancel request; a running executor stops only after stop evidence is confirmed.',
      label: 'Reason for cancellation',
      value: 'cancelled_by_user',
      submit: 'Request cancellation',
      endpoint: 'cancel',
      danger: true
    },
    rework: {
      title: 'Rework task',
      description: 'Queue another attempt on the same contract, within the maximum attempt count. Prior attempts, checks, and reviews remain in history.',
      label: 'Why is another attempt needed?',
      value: 'rework_requested',
      submit: 'Request rework',
      endpoint: 'rework',
      danger: false
    },
    resume: {
      title: 'Resume with input',
      description: 'Send input to the waiting worker. The gateway validates that the task is still waiting for input.',
      label: 'Input for the waiting worker',
      value: '',
      submit: 'Resume task',
      endpoint: 'resume',
      danger: false
    }
  };
  const config = configs[kind];
  if (!config) return;
  state.action = { ...base, kind, endpoint: config.endpoint };
  elements.actionTitle.textContent = config.title;
  elements.actionDescription.textContent = config.description;
  elements.actionInputLabel.textContent = config.label;
  elements.actionInput.value = config.value;
  elements.actionInput.required = true;
  elements.actionSubmit.textContent = config.submit;
  elements.actionSubmit.className = config.danger ? 'button button-danger' : 'button button-primary';
  elements.actionSubmit.disabled = false;
  clearFormError(elements.actionError);
  openDialog(elements.actionDialog, elements.actionInput);
}

function openConfirmStopDialog(view) {
  if (rejectReadOnlyAction()) return;
  const base = captureTaskForAction(view);
  if (!base) return;
  state.action = { ...base, kind: 'confirm_stop' };
  elements.confirmStopNote.value = 'Verified that no worker process remains for this task.';
  elements.submitConfirmStop.disabled = false;
  clearFormError(elements.confirmStopError);
  openDialog(elements.confirmStopDialog, elements.confirmStopNote);
}

function openReviewDialog(view) {
  if (rejectReadOnlyAction()) return;
  const base = captureTaskForAction(view);
  if (!base) return;
  state.review = base;
  elements.reviewVerdict.value = 'passed';
  elements.reviewSummary.value = '';
  elements.reviewReviewer.value = 'user';
  elements.submitReview.disabled = false;
  clearFormError(elements.reviewError);
  openDialog(elements.reviewDialog, elements.reviewSummary);
}

function acceptPrerequisites(view) {
  const checks = Array.isArray(view.checks) ? view.checks : [];
  const latest = view.latestReview;
  const reviewPassed = Boolean(latest && latest.verdict === 'passed' && latest.independent === true);
  const checksPassed = checks.length > 0 && checks.every((check) => check.status === 'passed');
  const stopConfirmed = view.stopConfirmed === true;
  return [
    { label: 'Latest review is independent and passed', met: reviewPassed },
    { label: 'At least one command check passed and none failed', met: checksPassed },
    { label: 'Executor stop is confirmed', met: stopConfirmed }
  ];
}

function updateAcceptSubmitState() {
  elements.acceptSubmit.disabled = !state.acceptReady || !elements.acceptConfirm.checked;
}

function openAcceptDialog(view) {
  if (rejectReadOnlyAction()) return;
  const base = captureTaskForAction(view);
  if (!base) return;
  state.action = { ...base, kind: 'accept', endpoint: 'accept' };
  const checks = acceptPrerequisites(view);
  state.acceptReady = checks.every((check) => check.met);
  elements.acceptChecklist.innerHTML = checks.map((check) => `<li>${badgeHtml(check.met ? 'Met' : 'Missing', check.met ? 'good' : 'bad')} ${escapeHtml(check.label)}</li>`).join('');
  elements.acceptConfirm.checked = false;
  elements.acceptConfirm.disabled = !state.acceptReady;
  elements.acceptSubmit.disabled = true;
  clearFormError(elements.acceptError);
  if (!state.acceptReady) {
    showFormError(elements.acceptError, 'The task no longer meets every acceptance prerequisite. Refresh the task and review its current state.');
  }
  openDialog(elements.acceptDialog, state.acceptReady ? elements.acceptConfirm : elements.closeAccept);
}

async function submitTaskAction() {
  if (rejectReadOnlyAction()) return;
  const action = state.action;
  if (!action || action.kind === 'confirm_stop' || action.kind === 'accept') return;
  const input = elements.actionInput.value.trim();
  if (!input) {
    showFormError(elements.actionError, action.kind === 'resume' ? 'Enter the input to send to the waiting worker.' : 'Enter a reason for this action.');
    elements.actionInput.focus();
    return;
  }
  clearFormError(elements.actionError);
  setButtonBusy(elements.actionSubmit, true, action.kind === 'resume' ? 'Resuming…' : 'Submitting…');
  const payload = {
    operationId: newOperationId(),
    expectedRevision: action.revision
  };
  if (action.attemptId) payload.expectedAttemptId = action.attemptId;
  if (action.kind === 'resume') payload.input = input;
  else payload.reason = input;
  try {
    await api(`/tasks/${encodeURIComponent(action.viewId)}/${action.endpoint}`, { method: 'POST', body: payload });
    const messages = {
      cancel: 'Cancellation requested. The task may wait for confirmed stop evidence.',
      rework: 'Rework requested. A new attempt will be queued.',
      resume: 'Input sent. The task was resumed.'
    };
    await refreshAfterAction(action.viewId, messages[action.kind] ?? 'Action completed.');
    state.action = null;
  } catch (error) {
    if (error.status === 401) return;
    showFormError(elements.actionError, error);
    if (error.status === 409 || error.status === 404) safely(loadTask(action.viewId, { silent: true }));
  } finally {
    setButtonBusy(elements.actionSubmit, false);
  }
}

async function submitConfirmStop() {
  if (rejectReadOnlyAction()) return;
  const action = state.action;
  if (!action || action.kind !== 'confirm_stop') return;
  const note = elements.confirmStopNote.value.trim();
  if (!note) {
    showFormError(elements.confirmStopError, 'Enter how you verified the executor stopped.');
    elements.confirmStopNote.focus();
    return;
  }
  clearFormError(elements.confirmStopError);
  setButtonBusy(elements.submitConfirmStop, true, 'Confirming…');
  try {
    const payload = {
      attemptId: action.attemptId,
      stopEvidence: {
        confirmed: true,
        source: 'not_running',
        at: new Date().toISOString(),
        note,
        actor: 'user'
      }
    };
    await api(`/tasks/${encodeURIComponent(action.viewId)}/confirm-stop`, { method: 'POST', body: payload });
    await refreshAfterAction(action.viewId, 'Stop confirmed. The gateway will continue the task lifecycle.');
    state.action = null;
  } catch (error) {
    if (error.status === 401) return;
    showFormError(elements.confirmStopError, error);
    if (error.status === 409 || error.status === 404) safely(loadTask(action.viewId, { silent: true }));
  } finally {
    setButtonBusy(elements.submitConfirmStop, false);
  }
}

async function submitReview() {
  if (rejectReadOnlyAction()) return;
  const review = state.review;
  if (!review) return;
  const summary = elements.reviewSummary.value.trim();
  const reviewer = elements.reviewReviewer.value.trim();
  if (!summary) {
    showFormError(elements.reviewError, 'Enter a review summary describing what you verified.');
    elements.reviewSummary.focus();
    return;
  }
  if (!reviewer) {
    showFormError(elements.reviewError, 'Enter a reviewer name or identifier.');
    elements.reviewReviewer.focus();
    return;
  }
  clearFormError(elements.reviewError);
  setButtonBusy(elements.submitReview, true, 'Saving…');
  try {
    const payload = {
      operationId: newOperationId(),
      expectedRevision: review.revision,
      verdict: elements.reviewVerdict.value,
      summary,
      reviewer,
      independent: false
    };
    if (review.attemptId) payload.expectedAttemptId = review.attemptId;
    await api(`/tasks/${encodeURIComponent(review.viewId)}/reviews`, { method: 'POST', body: payload });
    await refreshAfterAction(review.viewId, 'Manual review recorded.');
    state.review = null;
  } catch (error) {
    if (error.status === 401) return;
    showFormError(elements.reviewError, error);
    if (error.status === 409 || error.status === 404) safely(loadTask(review.viewId, { silent: true }));
  } finally {
    setButtonBusy(elements.submitReview, false);
  }
}

async function submitAccept() {
  if (rejectReadOnlyAction()) return;
  const action = state.action;
  if (!action || action.kind !== 'accept') return;
  if (!state.acceptReady || !elements.acceptConfirm.checked) {
    showFormError(elements.acceptError, 'Review the checklist and confirm that you want to accept this task.');
    return;
  }
  clearFormError(elements.acceptError);
  setButtonBusy(elements.acceptSubmit, true, 'Accepting…');
  const view = state.detail.view;
  const payload = {
    operationId: newOperationId(),
    expectedRevision: action.revision
  };
  if (action.attemptId) payload.expectedAttemptId = action.attemptId;
  if (view && view.latestReview && view.latestReview.verdict === 'passed' && view.latestReview.independent === true) {
    payload.reviewId = view.latestReview.id;
  }
  try {
    await api(`/tasks/${encodeURIComponent(action.viewId)}/accept`, { method: 'POST', body: payload });
    await refreshAfterAction(action.viewId, 'Task accepted.');
    state.action = null;
  } catch (error) {
    if (error.status === 401) return;
    showFormError(elements.acceptError, error);
    if (error.status === 409 || error.status === 404) safely(loadTask(action.viewId, { silent: true }));
  } finally {
    setButtonBusy(elements.acceptSubmit, false);
    updateAcceptSubmitState();
  }
}

async function copyText(text, successMessage) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(String(text));
    showToast(successMessage);
  } catch {
    showToast(`Copy failed. Task ID: ${text}`, { tone: 'error' });
  }
}

async function exportTask(taskId) {
  if (!taskId) return;
  try {
    const response = await httpFetch(`/tasks/${encodeURIComponent(taskId)}/export`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeFile = String(taskId).replace(/[^A-Za-z0-9._-]/g, '_') || 'task';
    link.href = url;
    link.download = `workbuddy-task-${safeFile}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Export download started.');
  } catch (error) {
    if (error.status === 401) return;
    showToast(`Export failed: ${errorText(error)}`, { tone: 'error' });
  }
}

function handleTaskAction(action) {
  const view = state.detail.view;
  if (!view) return;
  if (state.readOnly && (Object.hasOwn(ACTION_LABELS, action) || action === 'review')) {
    rejectReadOnlyAction();
    return;
  }
  const allowed = Array.isArray(view.allowedActions) ? view.allowedActions : [];
  if (Object.hasOwn(ACTION_LABELS, action) && !allowed.includes(action)) {
    showToast('That action is not currently allowed. Refresh the task and review its allowed actions.', { tone: 'error' });
    return;
  }
  switch (action) {
    case 'copy-id':
      safely(copyText(view.id, 'Task ID copied.'));
      break;
    case 'refresh-task':
      safely(loadTask(view.id, { silent: true }));
      break;
    case 'retry-detail':
      retrySelectedTask();
      break;
    case 'export':
      safely(exportTask(view.id));
      break;
    case 'cancel':
    case 'rework':
    case 'resume':
      openActionDialog(action, view);
      break;
    case 'confirm_stop':
      openConfirmStopDialog(view);
      break;
    case 'accept':
      openAcceptDialog(view);
      break;
    case 'review':
      if (view.state !== 'needs_review') {
        showToast('Manual review is available only while the task needs review.', { tone: 'error' });
      } else {
        openReviewDialog(view);
      }
      break;
    default:
      break;
  }
}

/* ---------- task creation form ---------- */

function updateCheckRowsUi() {
  const rows = [...elements.checkRows.querySelectorAll('[data-check-row]')];
  rows.forEach((row, index) => {
    const heading = row.querySelector('[data-check-heading]');
    if (heading) heading.textContent = `Check ${index + 1}`;
    const remove = row.querySelector('[data-remove-check]');
    if (remove) remove.setAttribute('aria-label', `Remove check ${index + 1}`);
  });
  elements.checksEmpty.hidden = rows.length > 0;
}

function addCheckRow() {
  if (rejectReadOnlyAction()) return;
  state.checkCounter += 1;
  const row = document.createElement('div');
  row.className = 'check-row';
  row.dataset.checkRow = '';
  row.innerHTML = `<div class="check-row-head">
      <strong data-check-heading>Check</strong>
      <button class="button button-small button-quiet" type="button" data-remove-check>Remove</button>
    </div>
    <div class="field-row">
      <label class="field">
        <span>Name</span>
        <input data-check-field="name" type="text" maxlength="80" required autocomplete="off">
      </label>
      <label class="field">
        <span>Executable</span>
        <input data-check-field="executable" type="text" maxlength="260" required autocomplete="off" spellcheck="false">
      </label>
    </div>
    <label class="field">
      <span>Arguments (JSON array)</span>
      <input data-check-field="args" type="text" value="[]" autocomplete="off" spellcheck="false">
    </label>
    <div class="field-row field-row-three">
      <label class="field">
        <span>Working directory</span>
        <input data-check-field="cwd" type="text" value="." autocomplete="off" spellcheck="false">
      </label>
      <label class="field">
        <span>Timeout (seconds)</span>
        <input data-check-field="timeoutSeconds" type="number" min="1" max="3600" value="60" required>
      </label>
      <label class="field">
        <span>Inputs (comma-separated)</span>
        <input data-check-field="inputs" type="text" autocomplete="off" spellcheck="false" placeholder="optional">
      </label>
    </div>
    <small class="hint" id="check-args-help-${state.checkCounter}">Arguments use a JSON string array; working directory is relative to the workspace. Leave inputs empty to use changed files in scope.</small>`;
  const argsInput = row.querySelector('[data-check-field="args"]');
  if (argsInput) argsInput.setAttribute('aria-describedby', `check-args-help-${state.checkCounter}`);
  elements.checkRows.appendChild(row);
  updateCheckRowsUi();
  const nameInput = row.querySelector('[data-check-field="name"]');
  if (nameInput) nameInput.focus();
}

function collectChecks() {
  const rows = [...elements.checkRows.querySelectorAll('[data-check-row]')];
  return rows.map((row, index) => {
    const number = index + 1;
    const field = (name) => row.querySelector(`[data-check-field="${name}"]`);
    const nameInput = field('name');
    const executableInput = field('executable');
    const argsInput = field('args');
    const cwdInput = field('cwd');
    const timeoutInput = field('timeoutSeconds');
    const inputsInput = field('inputs');
    const name = nameInput ? nameInput.value.trim() : '';
    const executable = executableInput ? executableInput.value.trim() : '';
    if (!name || !executable) throw new Error(`Check ${number}: name and executable are required.`);
    let args;
    try {
      args = JSON.parse((argsInput && argsInput.value.trim()) || '[]');
    } catch {
      throw new Error(`Check ${number}: arguments must be a JSON array of strings, for example ["--version"].`);
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error(`Check ${number}: arguments must be a JSON array of strings.`);
    }
    const timeoutSeconds = Number(timeoutInput ? timeoutInput.value : 60);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      throw new Error(`Check ${number}: timeout must be a whole number of seconds between 1 and 3600.`);
    }
    const cwd = (cwdInput && cwdInput.value.trim()) || '.';
    const inputs = (inputsInput && inputsInput.value.trim())
      ? [...new Set(inputsInput.value.split(',').map((value) => value.trim()).filter(Boolean))]
      : [];
    const check = { name, executable, args, cwd, timeoutSeconds };
    if (inputs.length) check.inputs = inputs;
    return check;
  });
}

function updateCreateButtonState() {
  const model = findSelectedModel();
  const ready = Boolean(model && elements.reasoningChoice.value && !elements.confirmSelection.disabled && elements.confirmSelection.checked);
  elements.createTaskButton.disabled = state.readOnly || state.creating || !ready;
}

function openNewTaskDialog() {
  if (rejectReadOnlyAction()) return;
  if (state.auth.gate || state.creating) return;
  elements.newTaskForm.reset();
  clearFormError(elements.newTaskError);
  elements.checkRows.innerHTML = '';
  state.checkCounter = 0;
  updateCheckRowsUi();
  elements.planRegistrationNote.textContent = '';
  state.modelSelection = { key: null, reasoning: '' };
  elements.confirmSelection.checked = false;
  populateWorkspacePresets();
  elements.workspacePreset.value = '';
  populateModelChoices({ reset: true });
  openDialog(elements.newTaskDialog, elements.taskTitle);
}

async function registerPlanFromForm() {
  if (rejectReadOnlyAction()) return;
  const planId = elements.planId.value.trim();
  const revision = Number(elements.planRevision.value);
  if (!planId || !Number.isInteger(revision) || revision < 0) {
    elements.planRegistrationNote.textContent = 'Enter a plan ID and a non-negative whole plan revision first.';
    showToast('Enter a plan ID and a non-negative whole plan revision first.', { tone: 'error' });
    return;
  }
  setButtonBusy(elements.registerPlanButton, true, 'Registering…');
  elements.planRegistrationNote.textContent = '';
  try {
    const result = await api('/plans', { method: 'POST', body: { planId, revision } });
    elements.planRegistrationNote.textContent = `Plan revision ${result?.plan?.revision ?? revision} registered for ${planId}.`;
    showToast('Plan revision registered.');
  } catch (error) {
    if (error.status !== 401) {
      elements.planRegistrationNote.textContent = `Plan registration failed: ${errorText(error)}`;
      showToast(`Plan registration failed: ${errorText(error)}`, { tone: 'error' });
    }
  } finally {
    setButtonBusy(elements.registerPlanButton, false);
  }
}

async function submitNewTask(event) {
  event.preventDefault();
  if (rejectReadOnlyAction()) return;
  if (state.creating) return;
  clearFormError(elements.newTaskError);
  try {
    if (!elements.newTaskForm.reportValidity()) return;
    const title = elements.taskTitle.value.trim();
    const objective = elements.taskObjective.value.trim();
    const workspace = elements.taskWorkspace.value.trim();
    const scopeRaw = elements.taskScope.value.trim();
    if (!title || !objective || !workspace || !scopeRaw) {
      throw new Error('Title, objective, workspace path, and allowed scope are required.');
    }
    const scope = scopeRaw.split(',').map((value) => value.trim()).filter(Boolean);
    if (scope.length === 0) throw new Error('Enter at least one allowed scope pattern.');
    const model = findSelectedModel();
    const reasoning = elements.reasoningChoice.value;
    if (!model || !reasoning) throw new Error('Select an enabled model and reasoning effort before creating the task.');
    if (!elements.confirmSelection.checked) throw new Error('Confirm the selected model and its pricing before creating the task.');
    if (!model.executorId || !model.connectionId || !model.providerId || !(model.modelId || model.id)) {
      throw new Error('The selected model entry is missing one of executorId, connectionId, providerId, or modelId. Refresh the model catalog.');
    }
    const maxAttempts = Number(elements.taskMaxAttempts.value);
    const timeoutSeconds = Number(elements.taskTimeout.value);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Max attempts must be a whole number between 1 and 20.');
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) throw new Error('Timeout must be a whole number of seconds between 1 and 86400.');
    const checks = collectChecks();

    const collaboration = {};
    const planId = elements.planId.value.trim();
    const sessionId = elements.sessionId.value.trim();
    if (planId) {
      const revision = Number(elements.planRevision.value);
      if (!Number.isInteger(revision) || revision < 0) throw new Error('Expected plan revision must be a non-negative whole number.');
      collaboration.planId = planId;
      collaboration.expectedPlanRevision = revision;
    }
    if (sessionId) collaboration.sessionId = sessionId;
    if (model.executorType === 'dsh' && (!collaboration.planId || !collaboration.sessionId)) {
      throw new Error('The selected DSH executor requires a Plan ID and Session ID. Open Collaboration fields, enter both, and register the plan revision before creating the task.');
    }

    const contract = {
      title,
      objective,
      workspace,
      scope,
      execution: {
        executorId: model.executorId,
        connectionId: model.connectionId,
        providerId: model.providerId,
        modelId: model.modelId ?? model.id,
        reasoningEffort: reasoning
      },
      maxAttempts,
      timeoutSeconds
    };
    if (checks.length) contract.checks = checks;
    if (Object.keys(collaboration).length) contract.collaboration = collaboration;

    state.creating = true;
    elements.createTaskButton.disabled = true;
    elements.createTaskButton.textContent = 'Creating…';
    const data = await api('/tasks', { method: 'POST', body: { operationId: newOperationId(), contract } });
    const created = data && typeof data === 'object' ? (data.id ? data : data.task) : null;
    if (!created || !created.id) throw new Error('The gateway created a task but did not return its ID. Refresh the task list to find it.');

    closeDialog(elements.newTaskDialog);
    state.selectedId = created.id;
    state.detail = { ...emptyDetail(), loading: true };
    state.lastSystemAt = 0;
    resetTaskFilters();
    renderTaskList();
    renderTask();
    renderInspector();
    showToast('Task created.');
    await Promise.all([
      loadTasks({ silent: false }),
      loadTask(created.id, { silent: false })
    ]);
  } catch (error) {
    if (error.status === 401) return;
    showFormError(elements.newTaskError, error);
  } finally {
    state.creating = false;
    elements.createTaskButton.textContent = 'Create task';
    updateModelConfirmation();
  }
}

/* ---------- system rendering ---------- */

function panelErrorHtml(key, error) {
  return `<div class="inline-error" role="alert">${escapeHtml(errorText(error))} <button class="button button-small" type="button" data-action="retry-panel" data-panel="${escapeHtml(key)}">Retry</button></div>`;
}

function panelBody(key, panel, renderData) {
  if (panel.data === null) {
    if (panel.error) return panelErrorHtml(key, panel.error);
    if (panel.loading) return '<p class="loading-line" role="status">Loading…</p>';
    return '<div class="inline-state">No data returned by the gateway.</div>';
  }
  let html = renderData(panel.data);
  if (panel.error) {
    html += `<div class="inline-warning" role="status">Refresh failed: ${escapeHtml(errorText(panel.error))} <button class="button button-small" type="button" data-action="retry-panel" data-panel="${escapeHtml(key)}">Retry</button></div>`;
  }
  return html;
}

function panelHtml(key, title, panel, renderData, { wide = false } = {}) {
  return `<section class="panel${wide ? ' panel-wide' : ''}" aria-labelledby="panel-${key}-title">
    <div class="section-head">
      <h3 id="panel-${key}-title">${escapeHtml(title)}</h3>
      ${panel.loading ? '<span class="badge">Refreshing</span>' : ''}
    </div>
    ${panelBody(key, panel, renderData)}
  </section>`;
}

function renderGenericData(data) {
  if (!data || typeof data !== 'object') {
    return `<p class="muted">${escapeHtml(data === null || data === undefined ? 'No data.' : String(data))}</p>`;
  }
  const keys = Object.keys(data).filter((key) => data[key] !== undefined);
  if (keys.length === 0) return '<p class="muted">The gateway returned no fields.</p>';
  const primitiveKeys = keys.filter((key) => data[key] === null || typeof data[key] !== 'object');
  const nestedKeys = keys.filter((key) => data[key] !== null && typeof data[key] === 'object');
  let html = '';
  if (primitiveKeys.length) {
    html += `<dl class="kv">${primitiveKeys.map((key) => kvRow(key, data[key] === null ? '<span class="muted">null</span>' : `<span>${escapeHtml(String(data[key]))}</span>`)).join('')}</dl>`;
  }
  for (const key of nestedKeys) {
    html += `<details data-detail="object-${escapeHtml(key)}"><summary data-focus-key="summary-object-${escapeHtml(key)}">${escapeHtml(key)}</summary>${preBlock(data[key])}</details>`;
  }
  return html;
}

function renderCountPills(title, counts) {
  let html = `<p class="code-block-label">${escapeHtml(title)}</p>`;
  if (!counts || typeof counts !== 'object' || Object.keys(counts).length === 0) {
    html += '<p class="muted">None recorded.</p>';
    return html;
  }
  html += `<div class="scope-list">${Object.entries(counts).map(([key, value]) => `<span class="badge">${escapeHtml(humanStatus(key))}: ${escapeHtml(value)}</span>`).join('')}</div>`;
  return html;
}

function renderStatsPanel(data) {
  const tasks = data && typeof data.tasks === 'object' && data.tasks ? data.tasks : {};
  const attempts = data && typeof data.attempts === 'object' && data.attempts ? data.attempts : {};
  const checks = data && typeof data.checks === 'object' && data.checks ? data.checks : {};
  const acceptance = data && typeof data.acceptance === 'object' && data.acceptance ? data.acceptance : {};
  const checkCounts = checks.byStatus && typeof checks.byStatus === 'object' ? checks.byStatus : {};
  const checkTotal = Object.values(checkCounts).reduce((sum, count) => sum + (Number(count) || 0), 0);
  const accepted = acceptance.accepted ?? tasks.byState?.accepted ?? 0;
  const terminal = acceptance.terminal ?? acceptance.sampleSize ?? 0;
  const metrics = [
    ['Tasks total', tasks.total ?? '—'],
    ['Attempts total', attempts.total ?? '—'],
    ['Accepted', accepted],
    ['Acceptance rate', formatPercent(acceptance.rate)],
    ['Terminal sample', terminal],
    ['Check runs', Object.keys(checkCounts).length ? checkTotal : '—']
  ];
  return `<div class="metric-grid">${metrics.map(([label, value]) => `<div class="metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div>
    <p class="hint">${acceptance.rate === null || acceptance.rate === undefined ? 'Acceptance rate is unknown until at least one terminal task exists.' : `Generated ${escapeHtml(formatDate(data.generatedAt))}.`}</p>
    ${renderCountPills('Tasks by state', tasks.byState)}
    ${renderCountPills('Attempts by state', attempts.byState)}
    ${renderCountPills('Checks by status', checkCounts)}`;
}

function renderQuotaPanel(data) {
  const known = data && data.known === true && data.remaining !== null && data.remaining !== undefined;
  const aggregateValue = known ? `${data.remaining}${data.unit ? ` ${data.unit}` : ''}` : 'Unknown';
  let html = `<div class="metric-grid">
    <div class="metric"><span>Aggregate remaining</span><strong>${escapeHtml(aggregateValue)}</strong></div>
    <div class="metric"><span>Status</span><strong>${known ? 'Known' : 'Unknown'}</strong></div>
  </div>`;
  if (data && typeof data.note === 'string' && data.note) html += `<p class="quota-note">${escapeHtml(data.note)}</p>`;
  const sources = Array.isArray(data?.sources) ? data.sources : [];
  if (sources.length === 0) {
    html += '<p class="muted">The gateway returned no per-source quota entries.</p>';
  } else {
    html += `<div class="table-wrap"><table>
      <thead><tr><th scope="col">Executor</th><th scope="col">Status</th><th scope="col">Remaining</th><th scope="col">Unit</th><th scope="col">Note</th></tr></thead>
      <tbody>${sources.map((source) => {
        const sourceKnown = source && source.known === true && source.remaining !== null && source.remaining !== undefined;
        return `<tr>
          <td>${escapeHtml(source?.executorId ?? '—')}</td>
          <td>${sourceKnown ? badgeHtml('Known', 'good') : badgeHtml('Unknown', 'warn')}</td>
          <td>${escapeHtml(sourceKnown ? source.remaining : 'Unknown')}</td>
          <td>${escapeHtml(source?.unit ?? '—')}</td>
          <td>${escapeHtml(source?.note ?? '—')}</td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;
  }
  return html;
}

function renderWorkspacesPanel(data) {
  const roots = Array.isArray(data?.roots) ? data.roots : [];
  const used = Array.isArray(data?.taskWorkspaces) ? data.taskWorkspaces : [];
  const list = (values, emptyText) => values.length
    ? `<ul class="plain-list">${values.map((value) => `<li><code>${escapeHtml(value)}</code></li>`).join('')}</ul>`
    : `<p class="muted">${escapeHtml(emptyText)}</p>`;
  return `<p class="code-block-label">Configured roots</p>${list(roots, 'No roots configured.')}
    <p class="code-block-label">Previously used task workspaces</p>${list(used, 'No task workspaces yet.')}
    <p class="hint">Directory browsing is not exposed by this gateway. Enter an absolute workspace path inside a configured root.</p>`;
}

function renderSystem() {
  if (state.auth.gate) return;
  const container = elements.systemView;
  const descriptor = captureFocusDescriptor(container);
  const openDetails = [...container.querySelectorAll('details[open][data-detail]')].map((item) => item.dataset.detail);
  const panels = [
    panelHtml('health', 'Gateway health', state.health, (data) => renderGenericData(data)),
    panelHtml('config', 'Runtime configuration', state.config, (data) => renderGenericData(data)),
    panelHtml('models', 'Model catalog', state.models, (data) => renderModelCatalog(data), { wide: true }),
    panelHtml('stats', 'Task statistics', state.stats, (data) => renderStatsPanel(data), { wide: true }),
    panelHtml('quota', 'Quota', state.quota, (data) => renderQuotaPanel(data)),
    panelHtml('workspaces', 'Workspaces', state.workspaces, (data) => renderWorkspacesPanel(data))
  ].join('');
  container.innerHTML = `<div class="system-page">
    <div class="system-head">
      <div>
        <p class="eyebrow">Gateway</p>
        <h2 tabindex="-1" data-focus-key="system-heading">System status and catalogs</h2>
        <p class="hint">Values come from the local gateway. Unavailable or unsupported panels say so instead of showing zeroes.</p>
      </div>
      <button class="button" type="button" data-action="refresh-system">Refresh system</button>
    </div>
    <div class="system-grid">${panels}</div>
  </div>`;
  for (const detail of container.querySelectorAll('details[data-detail]')) {
    if (openDetails.includes(detail.dataset.detail)) detail.open = true;
  }
  if (descriptor && !restoreFocusDescriptor(container, descriptor)) {
    const heading = container.querySelector('[data-focus-key="system-heading"]');
    if (heading) heading.focus();
  }
}

/* ---------- navigation and manual refresh ---------- */

function setView(view) {
  state.view = view === 'system' ? 'system' : 'tasks';
  if (state.view === 'system') {
    elements.tabSystem.setAttribute('aria-current', 'page');
    elements.tabTasks.removeAttribute('aria-current');
  } else {
    elements.tabTasks.setAttribute('aria-current', 'page');
    elements.tabSystem.removeAttribute('aria-current');
  }
  applyViewVisibility();
  if (state.view === 'system') {
    renderSystem();
    if (state.connected) safely(loadSystem({ force: false }));
  } else {
    renderTask();
  }
}

async function handleManualRefresh() {
  if (!state.connected || state.auth.gate) {
    if (state.auth.gate) await reconnectLocalSession();
    return;
  }
  elements.refreshButton.disabled = true;
  try {
    await Promise.all([
      loadHealth(),
      loadModels(),
      loadPanel('workspaces', '/workspaces'),
      loadPanel('stats', '/stats'),
      loadPanel('quota', '/quota'),
      loadPanel('config', '/config'),
      loadTasks({ silent: true }),
      state.selectedId ? loadTask(state.selectedId, { silent: true }) : Promise.resolve()
    ]);
    state.lastSystemAt = Date.now();
    if (state.view === 'system') renderSystem();
    if (state.tasks.error || state.health.error || state.models.error || state.workspaces.error || state.stats.error || state.quota.error || state.config.error) {
      showToast('Refresh finished with errors. Review the affected panels.', { tone: 'error' });
    }
  } finally {
    elements.refreshButton.disabled = false;
  }
}

async function handleBannerRetry() {
  if (state.auth.gate) {
    await reconnectLocalSession();
    return;
  }
  elements.bannerRetry.disabled = true;
  try {
    await loadHealth();
    if (state.connected) await pollNow();
  } finally {
    elements.bannerRetry.disabled = false;
  }
}

/* ---------- event binding ---------- */

function bindDialogClose(dialog, opener) {
  dialog.addEventListener('close', () => {
    state.dialogOpeners.delete(dialog);
    if (opener && opener.isConnected && !opener.disabled) {
      opener.focus();
    } else if (document.activeElement === document.body) {
      elements.detail.focus();
    }
  });
}

function handleTaskListClick(event) {
  const actionButton = closestFromEvent(event, '[data-action]');
  if (actionButton && elements.taskList.contains(actionButton)) {
    const action = actionButton.dataset.action;
    if (action === 'retry-tasks') {
      safely(loadTasks({ silent: state.tasks.items.length > 0 }));
    } else if (action === 'clear-search') {
      state.filters.search = '';
      elements.taskSearch.value = '';
      renderTaskList();
    } else if (action === 'clear-filters') {
      resetTaskFilters();
      safely(loadTasks({ silent: false }));
    }
    return;
  }
  const taskButton = closestFromEvent(event, '[data-task-id]');
  if (taskButton && elements.taskList.contains(taskButton)) {
    selectTask(taskButton.dataset.taskId);
  }
}

function handleTaskViewClick(event) {
  const button = closestFromEvent(event, '[data-action]');
  if (!button || !elements.taskView.contains(button)) return;
  handleTaskAction(button.dataset.action);
}

function handleSystemClick(event) {
  const button = closestFromEvent(event, '[data-action]');
  if (!button || !elements.systemView.contains(button)) return;
  if (button.dataset.action === 'refresh-system') {
    safely(loadSystem({ force: true }));
  } else if (button.dataset.action === 'retry-panel') {
    safely(retryPanel(button.dataset.panel));
  }
}

function bindEvents() {
  elements.tabTasks.addEventListener('click', () => setView('tasks'));
  elements.tabSystem.addEventListener('click', () => setView('system'));
  elements.refreshButton.addEventListener('click', () => safely(handleManualRefresh()));
  elements.bannerRetry.addEventListener('click', () => safely(handleBannerRetry()));
  elements.forgetToken.addEventListener('click', () => safely(handleForgetToken()));
  elements.authForm.addEventListener('submit', (event) => safely(handleAuthSubmit(event)));
  elements.retrySession.addEventListener('click', () => safely(reconnectLocalSession()));

  elements.stateFilter.addEventListener('change', () => {
    state.filters.state = elements.stateFilter.value;
    state.page = 1;
    safely(loadTasks({ silent: false }));
  });
  elements.executorFilter.addEventListener('change', () => {
    state.filters.executorId = elements.executorFilter.value;
    state.page = 1;
    safely(loadTasks({ silent: false }));
  });
  elements.taskSearch.addEventListener('input', () => {
    state.filters.search = elements.taskSearch.value;
    renderTaskList();
  });
  elements.pageSize.addEventListener('change', () => {
    const nextSize = Number(elements.pageSize.value);
    if (![10, 20, 50].includes(nextSize)) return;
    state.pageSize = nextSize;
    state.page = 1;
    safely(loadTasks({ silent: false }));
  });
  elements.prevPage.addEventListener('click', () => {
    if (state.page <= 1) return;
    state.page = pagerPage(state.page - 1);
    safely(loadTasks({ silent: false }));
  });
  elements.nextPage.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(state.tasks.total / state.pageSize));
    if (state.page >= totalPages) return;
    state.page = pagerPage(state.page + 1);
    safely(loadTasks({ silent: false }));
  });

  elements.taskList.addEventListener('click', handleTaskListClick);
  elements.taskView.addEventListener('click', handleTaskViewClick);
  elements.inspectorContent.addEventListener('click', (event) => {
    const button = closestFromEvent(event, '[data-action="retry-detail"]');
    if (button && elements.inspectorContent.contains(button)) retrySelectedTask();
  });
  elements.systemView.addEventListener('click', handleSystemClick);

  elements.copyIdButton.addEventListener('click', () => {
    if (!state.selectedId) return;
    safely(copyText(state.selectedId, 'Task ID copied.'));
  });

  elements.newTaskButton.addEventListener('click', openNewTaskDialog);
  elements.closeNewTask.addEventListener('click', () => closeDialog(elements.newTaskDialog));
  elements.cancelNewTask.addEventListener('click', () => closeDialog(elements.newTaskDialog));
  elements.newTaskForm.addEventListener('submit', (event) => safely(submitNewTask(event)));
  elements.addCheck.addEventListener('click', addCheckRow);
  elements.checkRows.addEventListener('click', (event) => {
    const button = closestFromEvent(event, '[data-remove-check]');
    if (button) {
      const row = button.closest('[data-check-row]');
      if (row) row.remove();
      updateCheckRowsUi();
    }
  });
  elements.workspacePreset.addEventListener('change', () => {
    if (elements.workspacePreset.value) elements.taskWorkspace.value = elements.workspacePreset.value;
  });
  elements.modelChoice.addEventListener('change', () => {
    const model = findSelectedModel();
    state.modelSelection.key = model ? modelKey(model) : null;
    state.modelSelection.reasoning = '';
    elements.confirmSelection.checked = false;
    populateReasoningChoices({ preserveReasoning: false });
    updateModelConfirmation();
  });
  elements.reasoningChoice.addEventListener('change', () => {
    state.modelSelection.reasoning = elements.reasoningChoice.value;
    updateModelConfirmation();
  });
  elements.confirmSelection.addEventListener('change', updateCreateButtonState);
  elements.catalogFromForm.addEventListener('click', openModelsDialog);
  elements.registerPlanButton.addEventListener('click', () => safely(registerPlanFromForm()));

  elements.closeAction.addEventListener('click', () => closeDialog(elements.actionDialog));
  elements.cancelAction.addEventListener('click', () => closeDialog(elements.actionDialog));
  elements.actionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    safely(submitTaskAction());
  });
  elements.closeReview.addEventListener('click', () => closeDialog(elements.reviewDialog));
  elements.cancelReview.addEventListener('click', () => closeDialog(elements.reviewDialog));
  elements.reviewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    safely(submitReview());
  });
  elements.closeConfirmStop.addEventListener('click', () => closeDialog(elements.confirmStopDialog));
  elements.cancelConfirmStop.addEventListener('click', () => closeDialog(elements.confirmStopDialog));
  elements.confirmStopForm.addEventListener('submit', (event) => {
    event.preventDefault();
    safely(submitConfirmStop());
  });
  elements.closeAccept.addEventListener('click', () => closeDialog(elements.acceptDialog));
  elements.cancelAccept.addEventListener('click', () => closeDialog(elements.acceptDialog));
  elements.acceptConfirm.addEventListener('change', updateAcceptSubmitState);
  elements.acceptForm.addEventListener('submit', (event) => {
    event.preventDefault();
    safely(submitAccept());
  });

  elements.closeModels.addEventListener('click', () => closeDialog(elements.modelsDialog));
  elements.closeModelsFooter.addEventListener('click', () => closeDialog(elements.modelsDialog));
  elements.modelsContent.addEventListener('click', (event) => {
    const button = closestFromEvent(event, '[data-action="retry-models-dialog"]');
    if (button) safely(loadModels());
  });

  bindDialogClose(elements.newTaskDialog, null);
  bindDialogClose(elements.actionDialog, null);
  bindDialogClose(elements.reviewDialog, null);
  bindDialogClose(elements.confirmStopDialog, null);
  bindDialogClose(elements.acceptDialog, null);
  bindDialogClose(elements.modelsDialog, null);
  elements.actionDialog.addEventListener('close', () => {
    if (state.action && state.action.kind !== 'accept' && state.action.kind !== 'confirm_stop') state.action = null;
  });
  elements.confirmStopDialog.addEventListener('close', () => {
    if (state.action && state.action.kind === 'confirm_stop') state.action = null;
  });
  elements.acceptDialog.addEventListener('close', () => {
    if (state.action && state.action.kind === 'accept') state.action = null;
    state.acceptReady = false;
  });
  elements.reviewDialog.addEventListener('close', () => {
    state.review = null;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopStream();
      if (state.connected) setStreamStatus('polling', 'Live updates paused while tab is hidden');
    } else if (state.connected) {
      state.lastPollAt = 0;
      safely(pollNow());
      connectStream();
    }
  });
  window.addEventListener('offline', () => {
    stopStream();
    showGatewayBanner('This browser is offline. Workbench data may be stale until the gateway is reachable.');
    if (state.connected) setStreamStatus('polling', 'Offline · updates paused');
  });
  window.addEventListener('online', () => {
    if (!state.connected) return;
    state.lastPollAt = 0;
    safely(pollNow());
    connectStream();
  });
  window.addEventListener('hashchange', () => {
    const linkedTaskId = requestedTaskIdFromLocation();
    if (!linkedTaskId || !state.connected || state.auth.gate) return;
    if (state.view !== 'tasks') setView('tasks');
    selectTask(linkedTaskId);
  });
}

/* ---------- boot ---------- */

async function initialize() {
  bindEvents();
  syncFilterControls();
  applyViewVisibility();
  setView('tasks');
  await loadHealth();
  await beginSession();
  ensurePolling();
}

initialize().catch((error) => {
  showGatewayBanner(errorText(error));
  showToast(errorText(error), { tone: 'error' });
});
