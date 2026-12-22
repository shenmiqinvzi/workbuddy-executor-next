import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WbxError, canonicalJson, isPlainObject, randomId, sha256, truncate } from '../util.mjs';
import { buildSpawnSpec, killTree, sanitizedEnvironment } from './checks.mjs';
import { WorkspaceGuard, safeRelativePath } from './workspace.mjs';

export const REVIEWER_PROTOCOL = 'wbx-reviewer/1';
export const DEFAULT_REVIEWER_ID = 'independent-semantic-reviewer';
export const REVIEWER_OUTPUT_SCHEMA = Object.freeze({
  protocol: REVIEWER_PROTOCOL,
  stdout: 'A single JSON object, and nothing else',
  fields: {
    verdict: "'passed' or 'failed'",
    summary: 'Non-empty review summary, at most 4000 characters',
    evidence: 'Non-empty array of {path, sha256?} objects or relative path strings from the provided artifact manifest',
    checks: 'Optional array of {name, status} where status is passed, failed or unknown'
  },
  exitCode: 'Exit 0 when a structured verdict was produced, including a failed verdict'
});

function reviewError(code, message, details = null) {
  return new WbxError(code, message, { status: 422, details: details ?? undefined });
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function lookupAdapter(adapters, key) {
  if (!adapters || !key) return null;
  if (adapters instanceof Map) return adapters.get(key) ?? null;
  return adapters[key] ?? null;
}

function normalizeEvidencePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
    throw reviewError('REVIEWER_EVIDENCE_INVALID', 'Reviewer evidence path must be a non-empty relative path');
  }
  const cleaned = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  try {
    return safeRelativePath(cleaned, 'review evidence path');
  } catch (error) {
    throw reviewError('REVIEWER_EVIDENCE_INVALID', `Reviewer evidence path is not a safe relative path: ${raw}`, { reason: error.message });
  }
}

export function validateReviewerPayload(value, artifacts = []) {
  if (!isPlainObject(value)) throw reviewError('REVIEWER_MALFORMED_OUTPUT', 'Reviewer output must be a JSON object');
  if (!['passed', 'failed'].includes(value.verdict)) {
    throw reviewError('REVIEWER_MALFORMED_OUTPUT', "Reviewer verdict must be 'passed' or 'failed'");
  }
  if (value.independent !== undefined && value.independent !== true) {
    throw reviewError('REVIEWER_IDENTITY_CONFLICT', 'Reviewer output declared that it was not independent');
  }
  if (typeof value.summary !== 'string' || value.summary.trim().length === 0 || value.summary.trim().length > 4000) {
    throw reviewError('REVIEWER_MALFORMED_OUTPUT', 'Reviewer summary must be a non-empty string of at most 4000 characters');
  }
  const summary = value.summary.trim();
  if (!Array.isArray(value.evidence) || value.evidence.length === 0) {
    throw reviewError('REVIEWER_EVIDENCE_MISSING', 'Reviewer output must include at least one evidence item with an artifact hash');
  }
  const manifest = new Map((Array.isArray(artifacts) ? artifacts : []).map((item) => [item.path, item]));
  const cited = [];
  const seen = new Set();
  for (const item of value.evidence) {
    const rawPath = typeof item === 'string' ? item : (isPlainObject(item) ? item.path : null);
    const evidencePath = normalizeEvidencePath(rawPath);
    const artifact = manifest.get(evidencePath);
    if (!artifact) {
      throw reviewError('REVIEWER_EVIDENCE_UNKNOWN', `Reviewer cited evidence not present in the reviewed artifact manifest: ${evidencePath}`);
    }
    if (isPlainObject(item) && item.sha256 !== undefined) {
      if (typeof item.sha256 !== 'string' || item.sha256.toLowerCase() !== artifact.sha256.toLowerCase()) {
        throw reviewError('REVIEWER_EVIDENCE_HASH_MISMATCH', `Reviewer evidence hash did not match the artifact hash for ${evidencePath}`, {
          path: evidencePath,
          expected: artifact.sha256,
          actual: item.sha256
        });
      }
    }
    if (!seen.has(evidencePath)) {
      seen.add(evidencePath);
      cited.push({ path: evidencePath, sha256: artifact.sha256, size: artifact.size, source: artifact.source });
    }
  }
  let checks = [];
  if (value.checks !== undefined) {
    if (!Array.isArray(value.checks)) throw reviewError('REVIEWER_MALFORMED_OUTPUT', 'Reviewer checks must be an array when present');
    checks = value.checks.map((check, index) => {
      if (!isPlainObject(check) || typeof check.name !== 'string' || check.name.length === 0 || !['passed', 'failed', 'unknown'].includes(check.status)) {
        throw reviewError('REVIEWER_MALFORMED_OUTPUT', `Reviewer check at index ${index} must have a name and status of passed, failed or unknown`);
      }
      return { name: check.name, status: check.status, ...(typeof check.detail === 'string' ? { detail: truncate(check.detail, 1000) } : {}) };
    });
    if (value.verdict === 'passed' && checks.some((check) => check.status !== 'passed')) {
      throw reviewError('REVIEWER_VERDICT_INCONSISTENT', 'Reviewer verdict is passed but at least one reported check is not passed');
    }
  }
  return { verdict: value.verdict, summary, evidence: cited, checks };
}

export function parseReviewerOutput(output, { artifacts = [] } = {}) {
  let value;
  if (isPlainObject(output)) value = output;
  else {
    const text = String(output ?? '').trim();
    if (!text) throw reviewError('REVIEWER_MALFORMED_OUTPUT', 'Reviewer produced no output');
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw reviewError('REVIEWER_MALFORMED_OUTPUT', `Reviewer output is not valid JSON: ${error.message}`);
    }
  }
  return validateReviewerPayload(value, artifacts);
}

export class SemanticReviewer {
  constructor(options = {}) {
    this.options = options;
    this.config = options.config ?? {};
    this.logger = options.logger ?? null;
    this.guard = options.guard ?? null;
    this.adapters = options.adapters ?? {};
    this.defaults = options.reviewer ?? this.config.reviewer ?? null;
    this.baseDir = options.baseDir ?? this.config.configDir ?? process.cwd();
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this._tempDir = options.tempDir ?? os.tmpdir();
  }

  async reviewTask(task, options = {}) {
    return this.review({ ...options, task });
  }

  async review(request = {}) {
    const state = {
      taskId: request?.taskId ?? null,
      attemptId: null,
      operationId: request?.operationId ?? randomId('review'),
      actor: null,
      revision: null,
      reviewerId: null,
      independent: true,
      worker: { executorId: null, providerId: null, modelId: null, attemptId: null },
      artifacts: [],
      snapshotDigest: null,
      artifactDigest: null,
      tempRoot: null,
      isolatedWorkspace: null
    };
    try {
      return await this._runReview(request, state);
    } catch (error) {
      const code = error instanceof WbxError ? error.code : 'REVIEWER_ERROR';
      const message = error?.message ?? String(error);
      return this._failure(code, message, state, { details: error?.details ?? null, independent: state.independent !== false });
    } finally {
      if (state.tempRoot) {
        try {
          fs.rmSync(state.tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {
          // Best effort cleanup of the isolated reviewer directory.
        }
      }
    }
  }

  async _runReview(request, state) {
    const task = request.task ?? null;
    const view = task?.task && task.task.contract ? task.task : task;
    const contract = request.contract ?? view?.contract ?? view ?? null;
    const taskId = request.taskId ?? view?.id ?? view?.taskId ?? contract?.taskId ?? null;
    const attemptId = request.expectedAttemptId ?? request.attemptId ?? view?.currentAttempt?.id ?? view?.attempt?.id ?? request.attempt?.id ?? null;
    const revision = request.expectedRevision ?? view?.revision ?? null;
    const workspace = request.workspace ?? view?.workspace ?? contract?.workspace ?? null;
    const scope = request.scope ?? view?.scope ?? contract?.scope ?? ['**'];
    const execution = request.worker?.execution ?? view?.execution ?? contract?.execution ?? view?.contract?.execution ?? null;
    const workerExecutorId = request.worker?.executorId ?? execution?.executorId ?? null;
    const workerProviderId = request.worker?.providerId ?? execution?.providerId ?? null;
    const workerModelId = request.worker?.modelId ?? execution?.modelId ?? null;

    state.taskId = taskId;
    state.attemptId = attemptId;
    state.revision = revision;
    state.actor = request.actor ?? 'independent-reviewer';
    state.worker = {
      executorId: workerExecutorId,
      providerId: workerProviderId,
      modelId: workerModelId,
      attemptId
    };

    const explicitReviewer = isPlainObject(request.reviewer) ? request.reviewer : {};
    const defaults = isPlainObject(this.defaults) ? this.defaults : {};
    const reviewerId = explicitReviewer.id ?? defaults.id ?? DEFAULT_REVIEWER_ID;
    state.reviewerId = reviewerId;
    const reviewerCommand = explicitReviewer.command ?? defaults.command ?? null;
    const reviewerArgs = Array.isArray(explicitReviewer.args) ? explicitReviewer.args : (Array.isArray(defaults.args) ? defaults.args : []);
    const reviewerEnv = {
      ...(isPlainObject(defaults.env) ? defaults.env : {}),
      ...(isPlainObject(explicitReviewer.env) ? explicitReviewer.env : {})
    };
    const timeoutSeconds = Number.isFinite(explicitReviewer.timeoutSeconds) && explicitReviewer.timeoutSeconds > 0
      ? explicitReviewer.timeoutSeconds
      : (Number.isFinite(defaults.timeoutSeconds) && defaults.timeoutSeconds > 0 ? defaults.timeoutSeconds : 300);
    const maxOutputBytes = Number.isInteger(explicitReviewer.maxOutputBytes) && explicitReviewer.maxOutputBytes >= 1024
      ? explicitReviewer.maxOutputBytes
      : (Number.isInteger(defaults.maxOutputBytes) && defaults.maxOutputBytes >= 1024 ? defaults.maxOutputBytes : 1024 * 1024);
    const maxSnapshotFiles = Number.isInteger(explicitReviewer.maxSnapshotFiles) && explicitReviewer.maxSnapshotFiles >= 1
      ? explicitReviewer.maxSnapshotFiles
      : (Number.isInteger(defaults.maxSnapshotFiles) && defaults.maxSnapshotFiles >= 1 ? defaults.maxSnapshotFiles : 500);
    const maxSnapshotBytes = Number.isInteger(explicitReviewer.maxSnapshotBytes) && explicitReviewer.maxSnapshotBytes >= 1024
      ? explicitReviewer.maxSnapshotBytes
      : (Number.isInteger(defaults.maxSnapshotBytes) && defaults.maxSnapshotBytes >= 1024 ? defaults.maxSnapshotBytes : 64 * 1024 * 1024);

    if (typeof reviewerId !== 'string' || reviewerId.length === 0 || reviewerId.length > 120) {
      throw reviewError('REVIEWER_IDENTITY_INVALID', 'Reviewer identity must be a non-empty string of at most 120 characters');
    }
    if (!taskId || typeof taskId !== 'string') throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'A taskId is required for an independent review');
    if (!attemptId || typeof attemptId !== 'string') throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'An attemptId is required for an independent review');
    if (!Number.isInteger(revision) || revision < 0) throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'An integer expectedRevision is required for an independent review');

    const adapter = explicitReviewer.adapter ?? lookupAdapter(this.adapters, explicitReviewer.adapterId ?? explicitReviewer.executorId ?? reviewerId);
    const reviewerExecutorId = explicitReviewer.executorId
      ?? (adapter && typeof adapter.id === 'string' ? adapter.id : null)
      ?? reviewerId;
    const reviewerProviderId = explicitReviewer.providerId ?? explicitReviewer.execution?.providerId ?? (adapter?.config?.providerId ?? null);
    const reviewerModelId = explicitReviewer.modelId ?? explicitReviewer.execution?.modelId ?? (adapter?.config?.modelId ?? null);

    if (explicitReviewer.independent === false) {
      state.independent = false;
      throw reviewError('REVIEWER_NOT_INDEPENDENT', 'A reviewer configured as dependent cannot perform independent review');
    }
    if (workerExecutorId && (reviewerId === workerExecutorId || reviewerExecutorId === workerExecutorId)) {
      state.independent = false;
      throw reviewError('REVIEWER_NOT_INDEPENDENT', `Reviewer ${reviewerId}/${reviewerExecutorId} is the same executor as the worker ${workerExecutorId}`);
    }
    if (adapter && request.worker?.adapter && adapter === request.worker.adapter) {
      state.independent = false;
      throw reviewError('REVIEWER_NOT_INDEPENDENT', 'The reviewer adapter instance is the same object as the worker adapter');
    }
    if (adapter && adapter.id && workerExecutorId && adapter.id === workerExecutorId) {
      state.independent = false;
      throw reviewError('REVIEWER_NOT_INDEPENDENT', `Reviewer adapter id ${adapter.id} matches the worker executor`);
    }
    if (adapter && reviewerCommand) {
      throw reviewError('REVIEWER_CONFIG_AMBIGUOUS', 'Configure either a reviewer command or a reviewer adapter, not both');
    }

    let reviewerExecution = null;
    if (adapter || reviewerProviderId || reviewerModelId) {
      const rawExecution = explicitReviewer.execution ?? {
        executorId: reviewerExecutorId,
        providerId: reviewerProviderId,
        modelId: reviewerModelId,
        reasoningEffort: explicitReviewer.reasoningEffort ?? 'low'
      };
      if (!isPlainObject(rawExecution) || typeof rawExecution.executorId !== 'string' || typeof rawExecution.providerId !== 'string' || typeof rawExecution.modelId !== 'string'
        || !rawExecution.executorId || !rawExecution.providerId || !rawExecution.modelId) {
        throw reviewError('REVIEWER_IDENTITY_INVALID', 'A reviewer execution requires explicit executorId, providerId and modelId');
      }
      if (adapter && adapter.id && rawExecution.executorId !== adapter.id) {
        throw reviewError('REVIEWER_IDENTITY_MISMATCH', `Reviewer execution executorId ${rawExecution.executorId} does not match reviewer adapter id ${adapter.id}`);
      }
      if (rawExecution.executorId === workerExecutorId) {
        state.independent = false;
        throw reviewError('REVIEWER_NOT_INDEPENDENT', `Reviewer execution executorId ${rawExecution.executorId} matches the worker executor`);
      }
      reviewerExecution = {
        executorId: rawExecution.executorId,
        connectionId: rawExecution.connectionId ?? explicitReviewer.connectionId ?? execution?.connectionId ?? 'reviewer',
        providerId: rawExecution.providerId,
        modelId: rawExecution.modelId,
        reasoningEffort: rawExecution.reasoningEffort ?? explicitReviewer.reasoningEffort ?? 'low'
      };
    }
    if (!adapter && !reviewerCommand) {
      throw reviewError('REVIEWER_NOT_CONFIGURED', 'No independent reviewer command or adapter is configured');
    }

    if (typeof reviewerCommand === 'string' || adapter === null) {
      // Validate command early; independent reviewer execution must be a real child process.
      if (reviewerCommand !== null && (typeof reviewerCommand !== 'string' || reviewerCommand.length === 0)) {
        throw reviewError('REVIEWER_NOT_CONFIGURED', 'Reviewer command must be a non-empty string');
      }
    }

    let guard = this.guard;
    if (!guard && workspace) {
      guard = new WorkspaceGuard({
        roots: [workspace],
        exclude: this.config?.workspace?.exclude ?? ['.git', 'node_modules', 'dist', 'coverage', '.next', '.cache'],
        maxScanFiles: this.config?.workspace?.maxScanFiles ?? 20000,
        maxFileBytes: this.config?.workspace?.maxFileBytes ?? 8 * 1024 * 1024,
        allowSymlinks: false
      });
    }
    if (workspace && !guard) throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'A workspace guard is required to snapshot a workspace');

    let snapshot = null;
    if (workspace) {
      if (!guard) throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'A workspace guard is required to snapshot a workspace');
      if (!Array.isArray(scope) || scope.length === 0) throw reviewError('REVIEW_CONTEXT_INCOMPLETE', 'scope must be a non-empty array of scope patterns');
      let resolvedWorkspace;
      try {
        resolvedWorkspace = guard.resolveWorkspace(workspace);
      } catch (error) {
        throw reviewError('REVIEW_WORKSPACE_INVALID', error.message);
      }
      snapshot = guard.snapshot(resolvedWorkspace, scope);
      if (snapshot.skipped?.length > 0) {
        throw reviewError('REVIEW_SNAPSHOT_INCOMPLETE', 'The isolated review snapshot could not include every in-scope artifact', snapshot.skipped.slice(0, 50));
      }
      if (snapshot.files.length > maxSnapshotFiles) {
        throw reviewError('REVIEW_SNAPSHOT_TOO_LARGE', `The review snapshot has ${snapshot.files.length} files, exceeding the limit of ${maxSnapshotFiles}`);
      }
      const totalBytes = snapshot.files.reduce((sum, file) => sum + (Number.isFinite(file.size) ? file.size : 0), 0);
      if (totalBytes > maxSnapshotBytes) {
        throw reviewError('REVIEW_SNAPSHOT_TOO_LARGE', `The review snapshot is ${totalBytes} bytes, exceeding the limit of ${maxSnapshotBytes}`);
      }
    }
    const hasInputPackage = request.inputPackage !== undefined && request.inputPackage !== null;
    if (!snapshot && !hasInputPackage) {
      throw reviewError('REVIEW_INPUT_REQUIRED', 'An independent review requires a workspace snapshot or an explicit inputPackage');
    }

    state.snapshotDigest = snapshot?.digest ?? null;
    const tempRoot = fs.mkdtempSync(path.join(this._tempDir, 'wbx-review-'));
    state.tempRoot = tempRoot;
    const isolatedWorkspace = path.join(tempRoot, 'workspace');
    fs.mkdirSync(isolatedWorkspace, { recursive: true });
    state.isolatedWorkspace = isolatedWorkspace;

    const artifacts = [];
    if (snapshot) {
      const workspaceRoot = snapshot.workspace;
      for (const file of snapshot.files) {
        const source = guard.resolveInside(workspaceRoot, file.path, { name: 'review snapshot file', mustExist: true });
        const destination = path.join(isolatedWorkspace, ...file.path.split('/'));
        if (!path.resolve(destination).startsWith(`${path.resolve(isolatedWorkspace)}${path.sep}`)) {
          throw reviewError('REVIEW_SNAPSHOT_INCOMPLETE', `Snapshot path escapes the isolated workspace: ${file.path}`);
        }
        const stat = fs.statSync(source);
        if (!stat.isFile()) throw reviewError('REVIEW_SNAPSHOT_INCOMPLETE', `Snapshot source is not a regular file: ${file.path}`);
        if (guard.maxFileBytes && stat.size > guard.maxFileBytes) {
          throw reviewError('REVIEW_SNAPSHOT_INCOMPLETE', `Snapshot source changed size beyond the guard limit: ${file.path}`);
        }
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
        const actualHash = sha256(fs.readFileSync(destination));
        if (actualHash !== file.sha256) {
          throw reviewError('REVIEW_SNAPSHOT_CHANGED', `Artifact changed while creating the isolated review snapshot: ${file.path}`, {
            path: file.path,
            expected: file.sha256,
            actual: actualHash
          });
        }
        artifacts.push({ path: file.path, size: file.size, sha256: file.sha256, source: 'workspace_snapshot' });
      }
    }

    let inputPackagePath = null;
    if (hasInputPackage) {
      let data;
      try {
        if (Buffer.isBuffer(request.inputPackage)) data = Buffer.from(request.inputPackage);
        else if (typeof request.inputPackage === 'string') data = Buffer.from(request.inputPackage, 'utf8');
        else data = Buffer.from(JSON.stringify(request.inputPackage, null, 2), 'utf8');
      } catch (error) {
        throw reviewError('REVIEW_INPUT_INVALID', `Could not serialize the explicit input package: ${error.message}`);
      }
      const packageRelative = '.wbx-review/input.json';
      if (artifacts.some((artifact) => artifact.path === packageRelative)) {
        throw reviewError('REVIEW_INPUT_INVALID', `Input package path collides with a workspace snapshot artifact: ${packageRelative}`);
      }
      const packageFull = path.join(isolatedWorkspace, ...packageRelative.split('/'));
      fs.mkdirSync(path.dirname(packageFull), { recursive: true });
      fs.writeFileSync(packageFull, data);
      const packageHash = sha256(fs.readFileSync(packageFull));
      if (packageHash !== sha256(data)) throw reviewError('REVIEW_INPUT_INVALID', 'Explicit input package changed while staging the isolated review');
      artifacts.push({ path: packageRelative, size: data.length, sha256: packageHash, source: 'input_package' });
      inputPackagePath = packageRelative;
    }
    if (artifacts.length === 0) throw reviewError('REVIEW_INPUT_EMPTY', 'The isolated review has no artifacts to review');
    artifacts.sort((a, b) => a.path.localeCompare(b.path));
    state.artifacts = artifacts;
    const artifactDigest = sha256(canonicalJson(artifacts.map(({ path: p, size, sha256: hash, source }) => ({ path: p, size, sha256: hash, source }))));
    state.artifactDigest = artifactDigest;

    const reviewerIdentity = {
      id: reviewerId,
      executorId: reviewerExecution?.executorId ?? reviewerExecutorId,
      mode: adapter ? 'adapter' : 'command',
      providerId: reviewerExecution?.providerId ?? null,
      modelId: reviewerExecution?.modelId ?? null
    };
    const reviewInput = {
      protocol: REVIEWER_PROTOCOL,
      reviewer: reviewerIdentity,
      task: {
        taskId,
        attemptId,
        title: contract?.title ?? view?.title ?? '',
        objective: contract?.objective ?? view?.objective ?? '',
        scope,
        workspace: '.',
        expectedRevision: revision
      },
      worker: state.worker,
      snapshot: {
        digest: snapshot?.digest ?? null,
        artifactDigest,
        root: '.'
      },
      artifacts,
      evidence: { manifest: artifacts },
      inputPackagePath,
      instructions: REVIEWER_OUTPUT_SCHEMA
    };
    const requestFile = path.join(tempRoot, 'request.json');
    fs.writeFileSync(requestFile, `${JSON.stringify(reviewInput, null, 2)}\n`, 'utf8');

    let executionInfo;
    let payload;
    if (adapter) {
      if (!reviewerExecution) throw reviewError('REVIEWER_IDENTITY_INVALID', 'Reviewer adapter requires an explicit reviewer execution');
      if (typeof adapter.execute !== 'function') throw reviewError('REVIEWER_CONFIG_INVALID', 'Configured reviewer adapter does not expose execute()');
      const reviewAttempt = { id: `review:${attemptId}`, session_id: null };
      const reviewerContract = {
        taskId,
        title: `Independent review for ${taskId}`,
        objective: JSON.stringify(reviewInput),
        workspace: isolatedWorkspace,
        scope: ['**'],
        execution: reviewerExecution,
        collaboration: { sessionId: null, planId: null },
        checks: [],
        metadata: { reviewer: true, reviewedTaskId: taskId, reviewedAttemptId: attemptId }
      };
      const result = await this._runAdapterReview(adapter, reviewerContract, reviewAttempt, reviewInput, timeoutSeconds, request.signal ?? null);
      if (!isPlainObject(result) || result.status !== 'completed') {
        const detail = isPlainObject(result) ? (result.error?.code ?? result.status) : 'invalid adapter result';
        throw reviewError('REVIEWER_ADAPTER_FAILED', `Reviewer adapter did not complete: ${detail}`);
      }
      let adapterResult = result.result;
      if (typeof adapterResult === 'string') {
        try { adapterResult = JSON.parse(adapterResult); } catch (error) {
          throw reviewError('REVIEWER_MALFORMED_OUTPUT', `Reviewer adapter output is not valid JSON: ${error.message}`);
        }
      }
      payload = validateReviewerPayload(adapterResult, artifacts);
      executionInfo = {
        mode: 'adapter',
        adapterId: reviewerExecution.executorId,
        status: result.status,
        exitCode: result.exitCode ?? null,
        stopEvidence: result.stopEvidence ?? null,
        usage: result.usage ?? null,
        durationMs: null
      };
    } else {
      const commandResult = await this._runCommandReview({
        command: reviewerCommand,
        args: reviewerArgs,
        env: reviewerEnv,
        timeoutSeconds,
        maxOutputBytes,
        isolatedWorkspace,
        tempRoot,
        requestFile,
        inputPackagePath: inputPackagePath ? path.join(isolatedWorkspace, ...inputPackagePath.split('/')) : null,
        reviewInput,
        signal: request.signal ?? null
      });
      if (commandResult.timedOut) throw reviewError('REVIEWER_TIMEOUT', `Reviewer command exceeded ${timeoutSeconds}s and was terminated`);
      if (commandResult.aborted) throw reviewError('REVIEWER_CANCELLED', 'Reviewer command was cancelled');
      if (commandResult.outputExceeded) throw reviewError('REVIEWER_OUTPUT_TOO_LARGE', `Reviewer output exceeded the ${maxOutputBytes} byte limit`);
      if (commandResult.spawnError) throw reviewError('REVIEWER_UNAVAILABLE', `Reviewer command could not start: ${commandResult.spawnError}`);
      if (commandResult.code !== 0) {
        throw reviewError('REVIEWER_NONZERO_EXIT', `Reviewer command exited with code ${commandResult.code ?? 'null'}`, {
          exitCode: commandResult.code ?? null,
          signal: commandResult.exitSignal ?? null,
          stderr: truncate(commandResult.stderr, 2000)
        });
      }
      payload = parseReviewerOutput(commandResult.stdout, { artifacts });
      executionInfo = {
        mode: 'command',
        command: reviewerCommand,
        args: commandResult.renderedArgs,
        exitCode: commandResult.code ?? null,
        signal: commandResult.exitSignal ?? null,
        stdoutSha256: sha256(commandResult.stdout),
        stderrSha256: sha256(commandResult.stderr),
        stdoutBytes: Buffer.byteLength(commandResult.stdout, 'utf8'),
        stderrBytes: Buffer.byteLength(commandResult.stderr, 'utf8'),
        durationMs: commandResult.durationMs,
        stdout: commandResult.stdout,
        stderr: truncate(commandResult.stderr, 4000)
      };
    }

    const summary = payload.summary;
    const review = {
      operationId: state.operationId,
      expectedRevision: revision,
      expectedAttemptId: attemptId,
      verdict: payload.verdict,
      summary,
      reviewer: reviewerId,
      independent: true,
      actor: state.actor
    };
    const createdAt = nowIso(this.now);
    const evidence = {
      protocol: REVIEWER_PROTOCOL,
      taskId,
      attemptId,
      reviewedAttemptId: attemptId,
      expectedRevision: revision,
      worker: state.worker,
      reviewer: reviewerIdentity,
      independent: true,
      snapshotDigest: snapshot?.digest ?? null,
      artifactDigest,
      artifactHashes: artifacts,
      citedEvidence: payload.evidence,
      checks: payload.checks,
      verdict: payload.verdict,
      summary,
      execution: executionInfo,
      createdAt
    };
    return {
      ok: true,
      verdict: payload.verdict,
      summary,
      reviewer: reviewerId,
      independent: true,
      taskId,
      attemptId,
      expectedRevision: revision,
      expectedAttemptId: attemptId,
      operationId: state.operationId,
      actor: state.actor,
      checks: payload.checks,
      artifacts,
      evidence,
      manualReviewArgs: review,
      review,
      failedClosed: false
    };
  }

  async _runCommandReview({ command, args, env, timeoutSeconds, maxOutputBytes, isolatedWorkspace, tempRoot, requestFile, inputPackagePath, reviewInput, signal }) {
    const placeholders = {
      workspace: isolatedWorkspace,
      root: tempRoot,
      package: inputPackagePath ?? '',
      request: requestFile,
      taskId: reviewInput.task.taskId,
      attemptId: reviewInput.task.attemptId,
      reviewerId: reviewInput.reviewer.id
    };
    const renderedArgs = args.map((arg) => String(arg).replaceAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (match, key) => placeholders[key] ?? match));
    const spec = buildSpawnSpec(command, renderedArgs, process.platform);
    const childEnv = sanitizedEnvironment({
      ...env,
      WBX_REVIEW_PROTOCOL: REVIEWER_PROTOCOL,
      WBX_REVIEW_TASK_ID: reviewInput.task.taskId,
      WBX_REVIEW_ATTEMPT_ID: reviewInput.task.attemptId,
      WBX_REVIEW_REVIEWER_ID: reviewInput.reviewer.id,
      WBX_REVIEW_WORKSPACE: isolatedWorkspace,
      WBX_REVIEW_ROOT: tempRoot,
      WBX_REVIEW_REQUEST: requestFile,
      WBX_REVIEW_PACKAGE: inputPackagePath ?? '',
      WBX_REVIEW_MANIFEST: requestFile
    });

    return await new Promise((resolve) => {
      const startedAt = Date.now();
      let child;
      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let timedOut = false;
      let aborted = false;
      let outputExceeded = false;
      let spawnError = null;
      let settled = false;
      let timer = null;
      let graceTimer = null;
      let onAbort = null;

      const stopChild = () => {
        if (!child) return;
        killTree(child).catch(() => {}).finally(() => {
          if (settled) return;
          graceTimer = setTimeout(() => finish(null, null), 2000);
          graceTimer.unref?.();
        });
      };
      onAbort = () => {
        if (settled) return;
        aborted = true;
        stopChild();
      };

      const finish = (code, exitSignal) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (onAbort) signal?.removeEventListener?.('abort', onAbort);
        resolve({
          code: code ?? null,
          exitSignal: exitSignal ?? null,
          stdout,
          stderr,
          timedOut,
          aborted,
          outputExceeded,
          spawnError,
          renderedArgs,
          durationMs: Date.now() - startedAt
        });
      };

      try {
        child = spawn(spec.executable, spec.args, {
          cwd: isolatedWorkspace,
          env: childEnv,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        spawnError = error.message;
        finish(null, null);
        return;
      }

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => {
        const size = Buffer.byteLength(chunk, 'utf8');
        outputBytes += size;
        if (outputBytes > maxOutputBytes) {
          outputExceeded = true;
          stopChild();
          return;
        }
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk) => {
        const size = Buffer.byteLength(chunk, 'utf8');
        outputBytes += size;
        if (outputBytes > maxOutputBytes) {
          outputExceeded = true;
          stopChild();
          return;
        }
        stderr += chunk;
      });
      child.stdin?.on('error', () => {});
      child.on('error', (error) => {
        if (settled) return;
        if (child.pid == null) {
          spawnError = error.message;
          finish(null, null);
        }
      });
      child.on('close', (code, exitSignal) => finish(code, exitSignal));

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        stopChild();
      }, Math.max(1, timeoutSeconds * 1000));

      try {
        child.stdin?.end(`${JSON.stringify(reviewInput)}\n`);
      } catch {
        // A short-lived reviewer may close stdin before the full request is written.
      }
    });
  }

  async _runAdapterReview(adapter, reviewerContract, reviewAttempt, reviewInput, timeoutSeconds, signal) {
    const controller = new AbortController();
    let timer = null;
    let removeAbort = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          try { Promise.resolve(adapter.cancel?.({ contract: reviewerContract, attempt: reviewAttempt, workspace: reviewerContract.workspace, reason: 'review_timeout' })).catch(() => {}); } catch { /* best effort */ }
          reject(reviewError('REVIEWER_TIMEOUT', `Reviewer adapter exceeded ${timeoutSeconds}s and was cancelled`));
        }, Math.max(1, timeoutSeconds * 1000));
      });
      const abortPromise = new Promise((_, reject) => {
        if (!signal) return;
        const onAbort = () => {
          controller.abort();
          try { Promise.resolve(adapter.cancel?.({ contract: reviewerContract, attempt: reviewAttempt, workspace: reviewerContract.workspace, reason: 'review_cancelled' })).catch(() => {}); } catch { /* best effort */ }
          reject(reviewError('REVIEWER_CANCELLED', 'Reviewer adapter was cancelled'));
        };
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener('abort', onAbort, { once: true });
          removeAbort = () => signal.removeEventListener('abort', onAbort);
        }
      });
      return await Promise.race([
        adapter.execute({ contract: reviewerContract, attempt: reviewAttempt, input: reviewInput, signal: controller.signal }),
        timeoutPromise,
        abortPromise
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (removeAbort) removeAbort();
    }
  }

  _failure(code, message, state, { details = null, independent = true } = {}) {
    const safeMessage = typeof message === 'string' && message.length > 0 ? message : code;
    const summary = truncate(`Independent review failed closed: ${safeMessage}`, 4000);
    const reviewerId = typeof state.reviewerId === 'string' && state.reviewerId.length > 0 ? state.reviewerId : DEFAULT_REVIEWER_ID;
    const canRecord = independent === true && typeof state.taskId === 'string' && typeof state.attemptId === 'string' && Number.isInteger(state.revision);
    const review = canRecord ? {
      operationId: state.operationId,
      expectedRevision: state.revision,
      expectedAttemptId: state.attemptId,
      verdict: 'failed',
      summary,
      reviewer: reviewerId,
      independent: true,
      actor: state.actor ?? 'independent-reviewer'
    } : null;
    const error = { code, message: safeMessage, ...(details !== null && details !== undefined ? { details } : {}) };
    const evidence = {
      protocol: REVIEWER_PROTOCOL,
      taskId: state.taskId,
      attemptId: state.attemptId,
      expectedRevision: state.revision,
      worker: state.worker,
      reviewer: { id: reviewerId },
      independent,
      snapshotDigest: state.snapshotDigest,
      artifactDigest: state.artifactDigest,
      artifactHashes: state.artifacts,
      citedEvidence: [],
      error,
      createdAt: nowIso(this.now)
    };
    return {
      ok: false,
      verdict: 'failed',
      summary,
      reviewer: reviewerId,
      independent,
      failedClosed: true,
      taskId: state.taskId,
      attemptId: state.attemptId,
      expectedRevision: state.revision,
      expectedAttemptId: state.attemptId,
      operationId: state.operationId,
      actor: state.actor ?? 'independent-reviewer',
      error,
      artifacts: state.artifacts,
      evidence,
      manualReviewArgs: review,
      review
    };
  }
}

export function createSemanticReviewer(options = {}) {
  return new SemanticReviewer(options);
}

export { isPlainObject };
