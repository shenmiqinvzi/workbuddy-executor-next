import { Executor } from './base.mjs';
import { WbxError } from '../util.mjs';
import { validateStopEvidence } from '../core/checks.mjs';

export class HttpBridgeExecutor extends Executor {
  constructor(options) {
    super(options);
    if (!/^https?:\/\//i.test(this.config.endpoint ?? '')) {
      throw new WbxError('CONFIG_INVALID', `HTTP bridge endpoint must be http(s): ${this.config.endpoint}`, { status: 400 });
    }
    this.endpoint = this.config.endpoint;
    this.cancelEndpoint = this.config.cancelEndpoint ?? null;
    this.quotaEndpoint = this.config.quotaEndpoint ?? null;
    this.inflight = new Map();
  }

  _inflightKey(contract, attempt) {
    return `${contract.taskId}:${attempt.id}`;
  }

  _expectedSession(context) {
    return context.attempt?.session_id ?? context.contract?.collaboration?.sessionId ?? null;
  }

  _validatedEvidence(evidence, context) {
    const check = validateStopEvidence(evidence, 'http-bridge', {
      now: Date.now(),
      taskId: context.contract?.taskId ?? null,
      attemptId: context.attempt?.id ?? null,
      sessionId: this._expectedSession(context),
      requireIdentity: true
    });
    return check.ok ? evidence : null;
  }

  _headers() {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(this.config.headers ?? {})
    };
  }

  _signal(signal, timeoutSeconds) {
    const timeout = AbortSignal.timeout((timeoutSeconds ?? 3600) * 1000);
    if (!signal) return timeout;
    return AbortSignal.any([signal, timeout]);
  }

  async _post(url, body, signal, timeoutSeconds) {
    const response = await fetch(url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
      signal: this._signal(signal, timeoutSeconds)
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* handled by caller */ }
    return { response, json, text };
  }

  _contextBody(contract, attempt, extra = {}) {
    return {
      protocol: 'wbx-bridge/1',
      taskId: contract.taskId,
      attemptId: attempt.id,
      title: contract.title,
      objective: contract.objective,
      workspace: contract.workspace,
      scope: contract.scope,
      execution: contract.execution,
      collaboration: contract.collaboration,
      policy: contract.policy,
      metadata: contract.metadata,
      sessionId: attempt.session_id ?? contract.collaboration?.sessionId ?? null,
      ...extra
    };
  }

  _normalize(json) {
    if (!json || typeof json !== 'object') {
      return { status: 'unknown', error: { code: 'BRIDGE_PROTOCOL_ERROR', message: 'Bridge returned a non-object response' }, stopEvidence: null };
    }
    // Authenticated reports cover every field except `reportAuth`. Keep the
    // signed object byte-for-byte equivalent at the JSON level so the scheduler
    // can verify the envelope instead of verifying a rewritten report.
    if (Object.prototype.hasOwnProperty.call(json, 'reportAuth') && json.reportAuth !== undefined && json.reportAuth !== null) {
      return json;
    }
    const status = ['completed', 'failed', 'cancelled', 'waiting_input', 'unknown'].includes(json.status) ? json.status : 'unknown';
    return {
      status,
      result: json.result ?? null,
      error: json.error ?? (status === 'unknown' ? { code: 'BRIDGE_PROTOCOL_ERROR', message: 'Bridge response has an unknown status' } : null),
      stopEvidence: json.stopEvidence ?? null,
      artifacts: Array.isArray(json.artifacts) ? json.artifacts : [],
      sessionId: json.sessionId ?? null,
      externalId: json.externalId ?? null,
      usage: json.usage ?? null,
      prompt: json.prompt ?? null
    };
  }

  async execute(context) {
    return this._request(context, { resumed: false, input: null });
  }

  async resume(context) {
    return this._request(context, { resumed: true, input: context.input ?? null });
  }

  async _request(context, { resumed, input }) {
    const { contract, attempt, signal } = context;
    const body = this._contextBody(contract, attempt, { resumed, input });
    const key = this._inflightKey(contract, attempt);
    const entry = { cancelEvidence: null };
    this.inflight.set(key, entry);
    try {
      const { response, json, text } = await this._post(this.endpoint, body, signal, this.config.timeoutSeconds ?? contract.timeoutSeconds);
      if (!response.ok) {
        const error = json?.error ?? { code: `BRIDGE_HTTP_${response.status}`, message: `Bridge returned HTTP ${response.status}` };
        if (response.status >= 500) {
          return { status: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: `Bridge failed with HTTP ${response.status}; remote side effects are unknown`, details: { error } }, stopEvidence: null };
        }
        return {
          status: 'failed',
          error,
          stopEvidence: { confirmed: true, source: 'not_dispatched', at: new Date().toISOString(), taskId: contract.taskId, attemptId: attempt.id },
          details: { httpStatus: response.status, body: text.slice(0, 1000) }
        };
      }
      if (json === null) {
        return { status: 'unknown', error: { code: 'BRIDGE_PROTOCOL_ERROR', message: 'Bridge returned invalid JSON' }, stopEvidence: null };
      }
      return this._normalize(json);
    } catch (error) {
      if (signal?.aborted) {
        return {
          status: 'cancelled',
          error: { code: signal.reason?.code ?? 'CANCELLED', message: 'Bridge request aborted by the scheduler' },
          stopEvidence: entry.cancelEvidence
        };
      }
      if (error?.name === 'TimeoutError') {
        return { status: 'unknown', error: { code: 'OUTCOME_UNKNOWN', message: 'Bridge request timed out; remote side effects are unknown' }, stopEvidence: null };
      }
      return { status: 'failed', error: { code: 'EXECUTOR_UNAVAILABLE', message: `Bridge request failed: ${error.message}` }, stopEvidence: { confirmed: true, source: 'not_dispatched', at: new Date().toISOString(), taskId: contract.taskId, attemptId: attempt.id } };
    } finally {
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    }
  }

  async cancel(context) {
    if (!this.cancelEndpoint) return { confirmed: false, stopEvidence: null, note: 'No cancel endpoint is configured; remote stop is unconfirmed.' };
    try {
      const { response, json } = await this._post(
        this.cancelEndpoint,
        this._contextBody(context.contract, context.attempt, { action: 'cancel', reason: context.reason ?? 'cancelled_by_user' }),
        AbortSignal.timeout(10000),
        10
      );
      if (!response.ok || !json?.stopEvidence) {
        return { confirmed: false, stopEvidence: null, note: `Bridge cancel returned HTTP ${response.status} without stop evidence.` };
      }
      const evidence = this._validatedEvidence(json.stopEvidence, context);
      if (!evidence) {
        return { confirmed: false, stopEvidence: null, note: 'Bridge cancel returned stop evidence that does not match this task execution.' };
      }
      const key = this._inflightKey(context.contract, context.attempt);
      const entry = this.inflight.get(key);
      if (entry) entry.cancelEvidence = evidence;
      return { confirmed: true, stopEvidence: evidence };
    } catch (error) {
      return { confirmed: false, stopEvidence: null, note: `Bridge cancel failed: ${error.message}` };
    }
  }

  async quota() {
    if (!this.quotaEndpoint) {
      return { known: false, remaining: null, unit: null, source: null, note: 'No quota endpoint is configured for this bridge.' };
    }
    try {
      const response = await fetch(this.quotaEndpoint, { headers: this._headers(), signal: AbortSignal.timeout(8000) });
      if (!response.ok) return { known: false, remaining: null, unit: null, source: this.quotaEndpoint, note: `Quota endpoint returned HTTP ${response.status}.` };
      const json = await response.json();
      if (json?.known === true && Number.isFinite(json.remaining)) {
        return { known: true, remaining: json.remaining, unit: json.unit ?? null, source: json.source ?? this.quotaEndpoint, note: json.note ?? null, observedAt: new Date().toISOString() };
      }
      return { known: false, remaining: null, unit: json?.unit ?? null, source: this.quotaEndpoint, note: json?.note ?? 'Quota endpoint did not return a known numeric value.' };
    } catch (error) {
      return { known: false, remaining: null, unit: null, source: this.quotaEndpoint, note: `Quota query failed: ${error.message}` };
    }
  }
}
