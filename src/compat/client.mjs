import fs from 'node:fs';
import path from 'node:path';

const TERMINAL = new Set(['completed', 'blocked', 'failed', 'cancelled', 'uncertain']);

export class AgentHubClientError extends Error {
  constructor(message, { status = 0, code = 'CLIENT_ERROR', details = null } = {}) {
    super(message);
    this.name = 'AgentHubClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function readTokenFile(file) {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function normalizeBaseUrl(value) {
  return String(value).replace(/\/+$/, '');
}

function queryString(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let id = null;
  let event = 'message';
  const data = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return null;
  const raw = data.join('\n');
  let parsed = raw;
  try { parsed = JSON.parse(raw); } catch { /* keep text */ }
  return { id, event, data: parsed };
}

export class AgentHubClient {
  constructor({ baseUrl = 'http://127.0.0.1:18765', token = null, fetch: fetchImpl = globalThis.fetch, timeoutMs = 30000, headers = {} } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new AgentHubClientError('A fetch implementation is required', { code: 'FETCH_REQUIRED' });
    }
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = typeof token === 'string' && token.length > 0 ? token : null;
    this.fetch = fetchImpl;
    this.timeoutMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : 30000;
    this.headers = { ...headers };
  }

  static local(options = {}) {
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const stateDirs = [];
    if (options.stateDir) stateDirs.push(path.resolve(options.stateDir));
    if (env.WBX_DATA_DIR) stateDirs.push(path.resolve(env.WBX_DATA_DIR));
    if (env.AGENT_HUB_STATE_DIR) stateDirs.push(path.resolve(env.AGENT_HUB_STATE_DIR));
    stateDirs.push(path.resolve(cwd, 'data'), path.resolve(cwd, 'data', 'platform'));

    let config = null;
    let configDataDir = null;
    if (options.configPath) {
      const configFile = path.resolve(options.configPath);
      const parsed = readJsonFile(configFile);
      if (parsed && typeof parsed === 'object') {
        config = parsed;
        if (parsed.dataDir && typeof parsed.dataDir === 'string') {
          configDataDir = path.resolve(path.dirname(configFile), parsed.dataDir);
          stateDirs.unshift(configDataDir);
        }
      }
    }

    let connection = null;
    let connectionDir = null;
    for (const directory of stateDirs) {
      for (const candidate of [path.join(directory, 'connection.json'), path.join(directory, 'platform', 'connection.json')]) {
        const parsed = readJsonFile(candidate);
        if (parsed && typeof parsed === 'object') {
          connection = parsed;
          connectionDir = path.dirname(candidate);
          break;
        }
      }
      if (connection) break;
    }

    const port = options.port ?? env.WBX_PORT ?? env.AGENT_HUB_PORT ?? config?.server?.port ?? 18765;
    const host = config?.server?.host ?? '127.0.0.1';
    const baseUrl = options.baseUrl ?? options.url ?? env.WBX_URL ?? env.AGENT_HUB_URL ?? connection?.url ?? `http://${host}:${port}`;

    let token = options.token ?? env.WBX_TOKEN ?? env.AGENT_HUB_TOKEN ?? config?.auth?.token ?? connection?.token ?? null;
    if (!token) {
      const tokenFiles = [];
      if (options.tokenFile) tokenFiles.push(path.resolve(options.tokenFile));
      if (connection?.tokenFile && connectionDir) tokenFiles.push(path.resolve(connectionDir, connection.tokenFile));
      if (config?.auth?.tokenFile && configDataDir) {
        tokenFiles.push(path.resolve(configDataDir, config.auth.tokenFile));
      }
      for (const directory of stateDirs) tokenFiles.push(path.join(directory, 'token'));
      for (const file of tokenFiles) {
        token = readTokenFile(file);
        if (token) break;
      }
    }

    return new AgentHubClient({
      baseUrl,
      token,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      headers: options.headers
    });
  }

  _headers(extra = {}) {
    const headers = { Accept: 'application/json', ...this.headers, ...extra };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async _request(method, requestPath, { body, query, signal, timeoutMs, headers = {} } = {}) {
    const url = `${this.baseUrl}${requestPath}${queryString(query)}`;
    const controller = new AbortController();
    const timeout = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : this.timeoutMs;
    const timer = setTimeout(() => controller.abort(new Error('AgentHubClient request timed out')), Math.max(1, timeout));
    let onAbort = null;
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else {
        onAbort = () => controller.abort(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    try {
      const response = await this.fetch(url, {
        method,
        headers: this._headers({
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers
        }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      const text = await response.text();
      let payload = null;
      if (text.length > 0) {
        try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
      }
      if (!response.ok) {
        const info = payload?.error ?? {};
        throw new AgentHubClientError(info.message ?? `HTTP ${response.status}`, {
          status: response.status,
          code: info.code ?? 'HTTP_ERROR',
          details: info.details ?? null
        });
      }
      return payload;
    } catch (error) {
      if (error instanceof AgentHubClientError) throw error;
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        throw new AgentHubClientError('Request was aborted or timed out', { code: 'ABORTED' });
      }
      throw new AgentHubClientError(error?.message ?? 'Network error', { code: 'NETWORK_ERROR' });
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async health() {
    return this._request('GET', '/v1/health');
  }

  async providers() {
    return this._request('GET', '/v1/providers');
  }

  async submit(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new AgentHubClientError('submit requires a request object', { code: 'VALIDATION_FAILED' });
    }
    if (typeof request.idempotencyKey !== 'string' || request.idempotencyKey.length === 0) {
      throw new AgentHubClientError('submit requires idempotencyKey', { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    const payload = await this._request('POST', '/v1/runs', { body: request });
    return payload.run;
  }

  async get(id, options = {}) {
    const payload = await this._request('GET', `/v1/runs/${encodeURIComponent(id)}`, options);
    return payload.run;
  }

  async list(query = {}, options = {}) {
    return this._request('GET', '/v1/runs', { query, ...options });
  }

  async wait(id, { timeoutSeconds = 45, signal } = {}) {
    const seconds = Math.max(0, Math.min(50, Math.trunc(Number(timeoutSeconds) || 0)));
    const payload = await this._request('GET', `/v1/runs/${encodeURIComponent(id)}/wait`, {
      query: { timeoutSeconds: seconds },
      signal,
      timeoutMs: Math.max(this.timeoutMs, (seconds + 15) * 1000)
    });
    return { ...payload.run, timedOut: Boolean(payload.timedOut) };
  }

  async run(request, { timeoutMs = 1800000, pollTimeoutSeconds = 45, signal } = {}) {
    let run = await this.submit(request);
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (!TERMINAL.has(run.status)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...run, timedOut: true };
      const seconds = Math.max(1, Math.min(50, pollTimeoutSeconds, Math.ceil(remaining / 1000)));
      run = await this.wait(run.id, { timeoutSeconds: seconds, signal });
      if (run.timedOut && Date.now() >= deadline) return run;
    }
    return { ...run, timedOut: false };
  }

  async events(id, { after, limit, signal } = {}) {
    return this._request('GET', `/v1/runs/${encodeURIComponent(id)}/events`, {
      query: { after, limit },
      signal
    });
  }

  async cancel(id, options = {}) {
    const body = typeof options === 'string' ? { reason: options } : options;
    const payload = await this._request('POST', `/v1/runs/${encodeURIComponent(id)}/cancel`, { body });
    return payload.run;
  }

  async rework(id, feedback, model = null, options = {}) {
    const body = { feedback, ...(model ? { model } : {}) };
    if (options && typeof options === 'object') Object.assign(body, options);
    const payload = await this._request('POST', `/v1/runs/${encodeURIComponent(id)}/rework`, { body });
    return payload.run;
  }

  async accept(id, note = '', evidence = null, options = {}) {
    const body = { note, ...(evidence !== null && evidence !== undefined ? { evidence } : {}) };
    if (options && typeof options === 'object') Object.assign(body, options);
    const payload = await this._request('POST', `/v1/runs/${encodeURIComponent(id)}/accept`, { body });
    return payload.run;
  }

  async models(sessionId = null, options = {}) {
    const query = { ...options };
    if (sessionId && typeof sessionId === 'string') query.sessionId = sessionId;
    else if (sessionId && typeof sessionId === 'object') Object.assign(query, sessionId);
    return this._request('GET', '/v1/models', { query });
  }

  async workspaces(options = {}) {
    return this._request('GET', '/v1/workspaces', { query: options });
  }

  async bindWorkspace(binding, options = {}) {
    const input = typeof binding === 'string' ? { workspace: binding } : binding;
    const provider = input?.provider ?? options.provider ?? 'workbuddy';
    const payload = await this._request('POST', `/v1/providers/${encodeURIComponent(provider)}/workspaces`, { body: input });
    return payload.binding;
  }

  async *stream(id, { after, signal } = {}) {
    const url = `${this.baseUrl}/v1/runs/${encodeURIComponent(id)}/stream${queryString({ after })}`;
    const response = await this.fetch(url, {
      method: 'GET',
      headers: this._headers({ Accept: 'text/event-stream' }),
      signal
    });
    if (!response.ok) {
      const text = await response.text();
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      const info = payload?.error ?? {};
      throw new AgentHubClientError(info.message ?? `HTTP ${response.status}`, {
        status: response.status,
        code: info.code ?? 'HTTP_ERROR',
        details: info.details ?? null
      });
    }
    const reader = response.body?.getReader?.();
    if (!reader) throw new AgentHubClientError('Streaming response has no body reader', { code: 'STREAM_UNAVAILABLE' });
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = parseSseBlock(block);
          if (event) yield event;
          boundary = buffer.indexOf('\n\n');
        }
      }
      if (buffer.trim().length > 0) {
        const event = parseSseBlock(buffer);
        if (event) yield event;
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
}

export default AgentHubClient;
