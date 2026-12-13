import { createServer } from "node:http";
import type { Server } from "node:http";
import type { RelayerState } from "./relayer.ts";

/** Prometheus text format. A value not known yet is left out. */
export function renderMetrics(s: RelayerState): string {
  const metrics: [name: string, help: string, value: bigint | number | null][] =
    [
      [
        "roxanchor_halted",
        "1 if anchoring stopped and needs a person",
        s.halted ? 1 : 0,
      ],
      ["roxanchor_rox_head_block", "Latest RoxChain block", s.roxHead],
      [
        "roxanchor_anchored_block",
        "Newest RoxChain block anchored on Base",
        s.anchoredBlock,
      ],
      [
        "roxanchor_finalized_block",
        "Newest RoxChain block whose anchor is final",
        s.finalizedBlock,
      ],
      ["roxanchor_anchors", "Anchors in the contract", s.nextSeq],
      [
        "roxanchor_anchors_finalized",
        "Anchors that are final",
        s.finalizedSeqCount,
      ],
      [
        "roxanchor_consecutive_errors",
        "Failed ticks in a row",
        s.consecutiveErrors,
      ],
      [
        "roxanchor_last_tick_timestamp_seconds",
        "When the last tick ended",
        s.lastTickAt === null ? null : s.lastTickAt / 1000,
      ],
    ];
  return metrics
    .filter(([, , value]) => value !== null)
    .map(
      ([name, help, value]) =>
        `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${value}\n`,
    )
    .join("");
}

/** `/metrics` for Prometheus, `/health` for the orchestrator (503 if halted or not ticking). */
export function startHttp(
  state: RelayerState,
  opts: { host: string; port: number; staleAfterMs: number },
): Server {
  const startedAt = Date.now();
  const server = createServer((req, res) => {
    if (req.url === "/metrics") {
      res.setHeader("content-type", "text/plain; version=0.0.4");
      res.end(renderMetrics(state));
    } else if (req.url === "/health") {
      const stale =
        Date.now() - (state.lastTickAt ?? startedAt) > opts.staleAfterMs;
      const ok = !state.halted && !stale;
      res.statusCode = ok ? 200 : 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok, halted: state.halted, stale }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  server.listen(opts.port, opts.host);
  return server;
}
