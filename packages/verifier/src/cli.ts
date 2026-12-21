#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Alerter, AnchorReader, JsonRpc } from "@roxchain-anchor/core";
import { ChainAuditor, verifyRange } from "./verify.ts";
import { Watcher } from "./watch.ts";
import type {
  AuditResult,
  RangeResult,
  Status,
  VerifyContext,
} from "./verify.ts";

const USAGE = `rox-verify: check RoxChain history against its anchors on Base

  rox-verify block <N> [--hash 0x..]   verify block N (and that it has this hash)
  rox-verify range <A> <B>             verify blocks A to B
  rox-verify chain                     verify every anchored block from genesis
  rox-verify chain --follow            keep verifying new anchors (watcher)
  rox-verify anchors                   list recent anchors

Required (flag or environment variable):
  --rox-rpc <url>       ROX_RPC_URL       any RoxChain node
  --base-rpc <url>      BASE_RPC_URL      any Base node
  --contract <address>  ANCHOR_CONTRACT   RoxChainAnchor, as published by Rox

Options:
  --json                machine-readable output
  --batch-size <n>      RoxChain headers per request (default 100)
  --fetch-ahead <n>     RoxChain requests in flight at once (default 4)
  --limit <n>           anchors: how many to list (default 20)
  --from-seq <n>        chain: start at this anchor and trust the one before it
  --interval <seconds>  --follow: time between checks (default 60)
  --max-lag <minutes>   --follow: alert if no new anchor is final for this long (default 60)
  --state <file>        --follow: keep progress here, and continue from it after a restart
  --full-every <hours>  --follow: check again from genesis this often (default 168, a week)
  --webhook <url>       --follow: post alerts here (ALERT_WEBHOOK_URL)

Exit codes: 0 verified, 1 MISMATCH or WRONG_HASH, 2 not anchored or not final yet, 3 could not check
`;

const EXIT: Record<Status, number> = {
  VERIFIED: 0,
  MISMATCH: 1,
  WRONG_HASH: 1,
  PENDING: 2,
  NOT_YET_ANCHORED: 2,
};

class UsageError extends Error {}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        "rox-rpc": { type: "string" },
        "base-rpc": { type: "string" },
        contract: { type: "string" },
        hash: { type: "string" },
        json: { type: "boolean", default: false },
        follow: { type: "boolean", default: false },
        "batch-size": { type: "string", default: "100" },
        "fetch-ahead": { type: "string", default: "4" },
        limit: { type: "string", default: "20" },
        "from-seq": { type: "string", default: "0" },
        interval: { type: "string", default: "60" },
        "max-lag": { type: "string", default: "60" },
        state: { type: "string" },
        "full-every": { type: "string", default: "168" },
        webhook: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function integer(name: string, value: string | undefined, min = 0n): bigint {
  if (value === undefined || !/^\d+$/.test(value) || BigInt(value) < min) {
    throw new UsageError(
      `${name} must be a whole number${min > 0n ? ` of at least ${min}` : ""}`,
    );
  }
  return BigInt(value);
}

/** More than this mostly adds load on the node: 16 measured no faster than 8. */
const MAX_FETCH_AHEAD = 64n;

function fetchAhead(value: string | undefined): number {
  const n = integer("--fetch-ahead", value, 1n);
  if (n > MAX_FETCH_AHEAD)
    throw new UsageError(`--fetch-ahead must be at most ${MAX_FETCH_AHEAD}`);
  return Number(n);
}

function required(
  flag: string,
  value: string | undefined,
  env: string,
): string {
  const v = value || process.env[env];
  if (!v) throw new UsageError(`missing --${flag} (or ${env})`);
  return v;
}

const toJson = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

function printRange(r: RangeResult): void {
  const what =
    r.from === r.to ? `block ${r.to}` : `blocks ${r.from} to ${r.to}`;
  console.log(`${r.status}: ${what}`);
  if (r.status === "MISMATCH") {
    console.log(`  at block ${r.mismatch!.block}: ${r.mismatch!.reason}`);
    console.log(
      "  This RPC serves data that differs from what was anchored. Try another RoxChain RPC to tell",
    );
    console.log("  a bad node from a rewritten chain.");
    return;
  }
  if (r.status === "NOT_YET_ANCHORED") {
    console.log(
      `  newest anchored block: ${r.lastAnchoredBlock ?? "none yet"}`,
    );
    return;
  }
  if (r.status === "WRONG_HASH")
    console.log(
      `  The anchored chain has a different block ${r.to} than the hash you gave.`,
    );
  console.log(`  hash of block ${r.to}: ${r.blockHash}`);
  console.log(
    `  anchor ${r.anchor!.seq} on Base records block ${r.anchor!.blockNumber}: ${r.anchor!.blockHash}`,
  );
  console.log(
    `  ${r.headersChecked} headers recomputed and linked up to that anchor`,
  );
  if (r.status === "PENDING")
    console.log(
      "  The data matches, but Base has not finalized this anchor yet. Check again in about 20 minutes.",
    );
}

function printAudit(r: AuditResult): void {
  const start = r.fromSeq === 0n ? "genesis" : `anchor ${r.fromSeq}`;
  if (r.status === "MISMATCH") {
    console.log(
      `MISMATCH: ${r.mismatch!.seq === undefined ? "" : `anchor ${r.mismatch!.seq}, `}block ${r.mismatch!.block}`,
    );
    console.log(`  ${r.mismatch!.reason}`);
    if (r.verifiedTo !== undefined)
      console.log(
        `  everything from ${start} to block ${r.verifiedTo} checked out`,
      );
  } else if (r.status === "NOT_YET_ANCHORED") {
    console.log(`NOT_YET_ANCHORED: no final anchor from ${start} on`);
  } else {
    console.log(`VERIFIED: ${start} to block ${r.verifiedTo}`);
    console.log(
      `  ${r.nextSeq - r.fromSeq} anchors match; ${r.headersChecked} headers recomputed and linked in this run`,
    );
  }
}

async function follow(
  watcher: Watcher,
  opts: { intervalMs: number; json: boolean },
) {
  const controller = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.once(sig, () => controller.abort());
  let lastSeq: bigint | undefined;
  while (!controller.signal.aborted) {
    const r = await watcher.tick();
    if (r && opts.json)
      console.log(toJson({ time: new Date().toISOString(), ...r }));
    else if (r && r.status !== "MISMATCH" && r.nextSeq !== lastSeq) printAudit(r);
    if (r && r.status !== "MISMATCH") lastSeq = r.nextSeq;
    await sleep(opts.intervalMs, undefined, {
      signal: controller.signal,
    }).catch(() => {}); // aborted: loop ends
  }
}

async function main(): Promise<number> {
  const { values: v, positionals } = parse();
  const [command, ...args] = positionals;
  if (v.help) {
    console.log(USAGE);
    return 0;
  }
  const arity: Record<string, number> = {
    block: 1,
    range: 2,
    chain: 0,
    anchors: 0,
  };
  if (command === undefined || !(command in arity))
    throw new UsageError(
      command ? `unknown command ${command}` : "no command given",
    );
  if (args.length !== arity[command])
    throw new UsageError(`${command} takes ${arity[command]} argument(s)`);
  if (
    v.hash !== undefined &&
    (command !== "block" || !/^0x[0-9a-fA-F]{64}$/.test(v.hash))
  ) {
    throw new UsageError(
      "--hash takes a 32-byte hex hash and works with the block command only",
    );
  }
  if (v.follow && command !== "chain")
    throw new UsageError("--follow works with the chain command only");
  if (v.state !== undefined && !v.follow)
    throw new UsageError("--state works with chain --follow only");
  if (v.state !== undefined && v["from-seq"] !== "0")
    throw new UsageError("--state and --from-seq cannot be used together");
  const blocks = args.map((a) => integer("a block number", a));
  if (blocks.length === 2 && blocks[0]! > blocks[1]!)
    throw new UsageError(
      "the range must go from the lower to the higher block",
    );

  const base = new JsonRpc(required("base-rpc", v["base-rpc"], "BASE_RPC_URL"));
  const anchors = new AnchorReader(
    base,
    required("contract", v.contract, "ANCHOR_CONTRACT"),
  );

  if (command === "anchors") {
    const latest = await anchors.snapshot("latest");
    if (!latest)
      throw new Error(
        "there is no contract at this address on this Base network",
      );
    const finalSeq = (await anchors.snapshot("finalized"))?.nextSeq ?? 0n;
    const limit = integer("--limit", v.limit, 1n);
    const from = latest.nextSeq > limit ? latest.nextSeq - limit : 0n;
    const list =
      latest.nextSeq > 0n
        ? await anchors.anchors(from, latest.nextSeq - 1n, latest.baseBlock)
        : [];
    const rows = list.map((a) => ({ ...a, final: a.seq < finalSeq }));
    if (v.json) {
      console.log(
        toJson({ contract: anchors.address, ...latest, anchors: rows }),
      );
    } else {
      console.log(
        `contract ${anchors.address} anchors RoxChain ${latest.roxChainId}`,
      );
      console.log(`submitter ${latest.submitter}, admin ${latest.admin}`);
      for (const a of rows)
        console.log(
          `#${a.seq}  block ${a.blockNumber}  ${a.blockHash}  ${a.final ? "final" : "pending"}`,
        );
      if (rows.length === 0) console.log("no anchors yet");
    }
    return 0;
  }

  let lastPrint = 0;
  const ctx: VerifyContext = {
    rox: new JsonRpc(required("rox-rpc", v["rox-rpc"], "ROX_RPC_URL")),
    anchors,
    batchSize: Number(integer("--batch-size", v["batch-size"], 1n)),
    fetchAhead: fetchAhead(v["fetch-ahead"]),
    onProgress: (block, target) => {
      if (!process.stderr.isTTY || Date.now() - lastPrint < 500) return;
      lastPrint = Date.now();
      process.stderr.write(`\rchecked block ${block} of ${target}\x1b[K`);
    },
  };
  const clearProgress = () =>
    void (lastPrint && process.stderr.write("\r\x1b[K"));

  if (command === "chain") {
    if (v.follow) {
      const intervalMs = Number(integer("--interval", v.interval, 1n)) * 1000;
      const maxLagMs = Number(integer("--max-lag", v["max-lag"], 1n)) * 60_000;
      const fullEveryMs = Number(integer("--full-every", v["full-every"], 1n)) * 3_600_000;
      const fromSeq = integer("--from-seq", v["from-seq"]);
      const watcher = new Watcher(
        ctx,
        {
          baseChainId: await base.chainId(),
          contract: anchors.address,
          alerter: new Alerter("rox-verify", {
            webhookUrl: v.webhook || process.env.ALERT_WEBHOOK_URL || undefined,
          }),
          maxLagMs,
          fullEveryMs,
          ...(v.state === undefined ? {} : { statePath: v.state }),
        },
        fromSeq,
      );
      await follow(watcher, { intervalMs, json: v.json });
      // A full check from genesis may still be running and would keep the process up for hours.
      // Stopping it is safe: progress is only saved after a check passes, and saving is atomic.
      if (watcher.fullCheck()) process.exit(0);
      return 0;
    }
    const auditor = new ChainAuditor(ctx, integer("--from-seq", v["from-seq"]));
    const r = await auditor.advance();
    clearProgress();
    if (v.json) console.log(toJson(r));
    else printAudit(r);
    return EXIT[r.status];
  }

  const r = await verifyRange(ctx, blocks[0]!, blocks.at(-1)!, v.hash);
  clearProgress();
  if (v.json) console.log(toJson(r));
  else printRange(r);
  return EXIT[r.status];
}

try {
  process.exitCode = await main();
} catch (e) {
  console.error(`rox-verify: ${(e as Error).message}`);
  if (e instanceof UsageError)
    console.error("Run 'rox-verify --help' for usage.");
  process.exitCode = 3;
}
