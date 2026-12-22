import { NativeAdapter, extractStopEvidenceFromOutput } from './native-common.mjs';

export class DshExecutor extends NativeAdapter {
  constructor(options) {
    super({ ...options, config: { ...(options?.config ?? {}), type: 'dsh' } });
  }

  _commandStopEvidence(entry, { stdout } = {}) {
    return extractStopEvidenceFromOutput(stdout, {
      type: 'dsh',
      requestIds: [entry.requestId],
      taskId: entry.taskId,
      attemptId: entry.attemptId,
      sessionId: entry.sessionId,
      now: Date.now()
    });
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      dsh: {
        requires: ['collaboration.planId', 'existing bound sessionId'],
        rejects: ['default_session', 'latest_session', 'new_unbound_session'],
        hostVerified: false
      }
    };
  }
}
