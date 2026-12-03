// ============================================================
// Phase F2.5: 托管云端 Heartbeat 与自动化编排（PR / Webhook / Cron）
// ============================================================

export interface CloudTriggerEvent {
  triggerId: string;
  source: "github_pr" | "alert_webhook" | "cron";
  teamId: string;
  payloadSummary: string;
  triggeredAt: string;
  status: "queued" | "dispatched";
}

export class CloudHeartbeatScheduler {
  private readonly runs: CloudTriggerEvent[] = [];

  dispatchTrigger(input: {
    source: CloudTriggerEvent["source"];
    teamId: string;
    payloadSummary: string;
  }): CloudTriggerEvent {
    const evt: CloudTriggerEvent = {
      triggerId: `cloud-${Date.now().toString(36)}-${this.runs.length + 1}`,
      source: input.source,
      teamId: input.teamId,
      payloadSummary: input.payloadSummary.slice(0, 500),
      triggeredAt: new Date().toISOString(),
      status: "dispatched",
    };
    this.runs.push(evt);
    return evt;
  }

  listTriggers(): CloudTriggerEvent[] {
    return [...this.runs];
  }
}
