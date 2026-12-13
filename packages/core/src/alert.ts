export type AlertSeverity = "critical" | "high" | "medium";

/**
 * Prints alerts and optionally posts them to a webhook as
 * `{ text, severity, key }` (the `text` field is what Slack-style hooks show).
 * The same `key` is repeated at most once per `repeatMs`.
 */
export class Alerter {
  private readonly lastSent = new Map<string, number>();
  private readonly source: string;
  private readonly webhookUrl: string | undefined;
  private readonly repeatMs: number;
  private readonly now: () => number;

  constructor(
    source: string,
    opts: {
      webhookUrl?: string | undefined;
      repeatMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.source = source;
    this.webhookUrl = opts.webhookUrl;
    this.repeatMs = opts.repeatMs ?? 3_600_000;
    this.now = opts.now ?? Date.now;
  }

  async raise(
    key: string,
    severity: AlertSeverity,
    message: string,
  ): Promise<void> {
    const last = this.lastSent.get(key);
    if (last !== undefined && this.now() - last < this.repeatMs) return;
    this.lastSent.set(key, this.now());
    const text = `[${severity.toUpperCase()}] ${this.source}: ${message}`;
    console.error(text);
    if (!this.webhookUrl) return;
    try {
      const res = await fetch(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, severity, key }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      this.lastSent.delete(key); // not delivered: try again next time
      console.error(
        `alert webhook failed: ${(e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message}`,
      );
    }
  }

  /** The condition is over; the next occurrence alerts immediately. */
  clear(key: string): void {
    this.lastSent.delete(key);
  }
}
