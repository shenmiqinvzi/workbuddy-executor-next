import { WbxError, assertInteger, assertPlainObject, assertString, parseJson, truncate } from '../util.mjs';

/**
 * Connects the read-only independent semantic reviewer to the immutable review
 * ledger. The reviewer never changes the worker attempt, and its verdict is
 * recorded as a separate review that can block acceptance.
 */
export class SemanticReviewService {
  constructor({ taskService, reviewer, logger = null } = {}) {
    if (!taskService) throw new Error('SemanticReviewService requires TaskService');
    if (!reviewer) throw new Error('SemanticReviewService requires SemanticReviewer');
    this.taskService = taskService;
    this.reviewer = reviewer;
    this.logger = logger;
    this.inflight = new Map();
  }

  async reviewTask(taskId, { operationId, expectedRevision, expectedAttemptId = null, actor = 'independent-reviewer' } = {}) {
    assertString(taskId, 'taskId', { min: 1, max: 200 });
    assertString(operationId, 'operationId', { min: 1, max: 200 });
    assertInteger(expectedRevision, 'expectedRevision', { min: 1 });
    if (expectedAttemptId !== null && expectedAttemptId !== undefined) {
      assertString(expectedAttemptId, 'expectedAttemptId', { min: 1, max: 200 });
    }

    const previous = this.db.get('SELECT * FROM operations WHERE operation_id = ?', operationId);
    if (previous) {
      if (previous.task_id !== taskId || previous.kind !== 'review.create') {
        throw new WbxError('OPERATION_CONFLICT', `Operation ${operationId} was already used with a different request`, { status: 409 });
      }
      const audit = this.db.all(
        "SELECT detail_json FROM audit_log WHERE task_id = ? AND action = 'review.create' ORDER BY id DESC LIMIT 50",
        taskId
      ).map((row) => parseJson(row.detail_json, null)).find((detail) => detail?.operationId === operationId);
      if (!audit || audit.expectedRevision !== expectedRevision || (audit.expectedAttemptId ?? null) !== (expectedAttemptId ?? null)) {
        throw new WbxError('OPERATION_CONFLICT', `Operation ${operationId} was already used with a different request`, { status: 409 });
      }
      return parseJson(previous.response_json, null);
    }

    const key = `${taskId}\u0000${operationId}`;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const pending = this._reviewAndRecord(taskId, { operationId, expectedRevision, expectedAttemptId, actor })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, pending);
    return pending;
  }

  async _reviewAndRecord(taskId, { operationId, expectedRevision, expectedAttemptId, actor }) {
    const view = this.taskService.getTaskView(taskId);
    if (view.revision !== expectedRevision) {
      throw new WbxError('STALE_REVISION', `Expected revision ${expectedRevision}, current revision is ${view.revision}`, { status: 409 });
    }
    if (view.state !== 'needs_review') {
      throw new WbxError('INVALID_TRANSITION', `Semantic review requires needs_review state, current=${view.state}`, { status: 409 });
    }
    const attempt = view.currentAttempt ?? null;
    if (!attempt?.id) throw new WbxError('ATTEMPT_REQUIRED', 'Semantic review requires a current attempt', { status: 409 });
    if (expectedAttemptId && attempt.id !== expectedAttemptId) {
      throw new WbxError('STALE_ATTEMPT', `Expected attempt ${expectedAttemptId}, current attempt is ${attempt.id}`, { status: 409 });
    }

    const result = await this.reviewer.review({
      task: view,
      taskId,
      expectedRevision: view.revision,
      expectedAttemptId: attempt.id,
      operationId,
      actor
    });

    const persisted = this.taskService.createManualReview(taskId, {
      operationId,
      expectedRevision: view.revision,
      expectedAttemptId: attempt.id,
      verdict: result.verdict === 'passed' ? 'passed' : 'failed',
      summary: truncate(result.summary || (result.ok ? 'Independent semantic review completed.' : 'Independent semantic review failed closed.'), 4000),
      reviewer: truncate(String(result.reviewer || 'independent-semantic-reviewer'), 120),
      independent: result.independent === true,
      reviewerIndependentVerified: result.independent === true,
      actor
    });
    if (!result.ok) {
      this.logger?.warn?.('semantic reviewer failed closed', {
        taskId,
        operationId,
        code: result.error?.code ?? 'REVIEWER_ERROR',
        message: result.error?.message ?? result.summary ?? 'unknown error'
      });
    }
    return {
      ...persisted,
      semanticReview: {
        ok: result.ok === true,
        verdict: result.verdict,
        summary: result.summary,
        reviewer: result.reviewer,
        independent: result.independent === true,
        failedClosed: result.failedClosed === true,
        ...(result.error ? { error: result.error } : {})
      }
    };
  }

  get db() {
    return this.taskService.db;
  }
}

export function createSemanticReviewService(options = {}) {
  return new SemanticReviewService(options);
}
