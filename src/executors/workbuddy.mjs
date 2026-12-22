import { NativeAdapter, extractStopEvidenceFromOutput } from './native-common.mjs';

export class WorkBuddyExecutor extends NativeAdapter {
  constructor(options) {
    super({ ...options, config: { ...(options?.config ?? {}), type: 'workbuddy' } });
  }

  _commandStopEvidence(entry, { stdout } = {}) {
    return extractStopEvidenceFromOutput(stdout, {
      type: 'workbuddy',
      requestIds: [entry.requestId],
      taskId: entry.taskId,
      attemptId: entry.attemptId,
      sessionId: entry.sessionId,
      now: Date.now()
    });
  }

  getCapabilities() {
    const nativeUiAvailable = false;
    const nativeUiAutomationReason = process.platform === 'darwin'
      ? 'native_ui_automation_not_implemented'
      : 'native_workbuddy_macos_ui_automation_unavailable_on_host';
    return {
      ...super.getCapabilities(),
      nativeUiAutomation: nativeUiAvailable,
      nativeUiAutomationReason,
      workbuddy: {
        nativeUiAutomation: { available: nativeUiAvailable, reason: nativeUiAutomationReason },
        host: { platform: process.platform, nativeUiHostPresent: false },
        sessionSelection: 'bound_session_only_no_latest_or_default',
        hostVerified: false
      }
    };
  }
}
