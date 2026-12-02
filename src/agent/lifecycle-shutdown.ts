// ============================================================
// 轻灵 - AgentLoop 关闭生命周期协调（从 AgentLoop 抽出）
// agent-runtime 层
// ============================================================

import { getBackgroundTaskRegistry } from "../runtime/background-tasks.js";

export interface AgentShutdownHost {
  sessionId: string;
  runtimeRootDir: string;
  activeRunId?: string;
  sessionLeaseToken?: string;
  initPromise: Promise<unknown>;
  getWorkspaceDir(): string;
  cancelActiveRun(): void;
  waitForBackgroundTerminations(): Promise<void>;
  releaseSessionLease(): void;
  emit(event: string, ...args: unknown[]): void;
  cancelAllApprovals(): void;
  closeSessionActor(): Promise<void>;
  closeRuntimeJournal(): void;
  notifyJsonHooksSessionEnd(): Promise<void>;
  stopMetricsAndPurge(retentionDays: number): Promise<void>;
  flushTelemetrySessionEnd(): Promise<void>;
  cancelBackgroundSkillReview(): void;
  shutdownOtelBridge(): Promise<void>;
  stopChannel(): Promise<void>;
  shutdownRuntimeServices(): Promise<void>;
  stopDashboardServer(): void;
  hasMessages(): boolean;
  linkSessionGraph(): Promise<void>;
  shutdownMemoryStore(): Promise<void>;
  closeWal(): Promise<void>;
}

export async function executeAgentShutdown(host: AgentShutdownHost): Promise<void> {
  host.cancelActiveRun();
  await host.waitForBackgroundTerminations();
  try {
    await getBackgroundTaskRegistry(host.runtimeRootDir).terminateOwned({
      workspaceDir: host.getWorkspaceDir(),
      sessionId: host.sessionId,
      leaseToken: host.sessionLeaseToken,
    });
  } catch (error) {
    host.emit(
      "background_cancel_failed",
      host.activeRunId ?? "session",
      error instanceof Error ? error.message : String(error)
    );
  }
  host.releaseSessionLease();
  try {
    await host.initPromise;
  } catch {
    // ignore init failure in shutdown path
  }
  host.cancelAllApprovals();
  await host.closeSessionActor();
  host.closeRuntimeJournal();
  await host.notifyJsonHooksSessionEnd();
  const retentionDays = Number(process.env.QLING_METRICS_RETENTION_DAYS ?? "30");
  await host.stopMetricsAndPurge(retentionDays);
  await host.flushTelemetrySessionEnd();
  host.cancelBackgroundSkillReview();
  await host.shutdownOtelBridge();
  await host.stopChannel();
  await host.shutdownRuntimeServices();
  host.stopDashboardServer();
  try {
    if (host.hasMessages()) {
      await host.linkSessionGraph();
    }
  } catch (err) {
    console.error("[Memory] linkSessionGraph error:", err);
  }
  await host.shutdownMemoryStore();
  await host.closeWal();
}
