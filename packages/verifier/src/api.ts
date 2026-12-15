import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import { verifyRange } from "./verify.ts";
import type { RangeResult, VerifyContext } from "./verify.ts";

export interface ApiOptions {
  /** Shown to callers so they can check it against the published address. */
  contract: string;
  /** Most block headers one request may make us read. */
  maxHeaders?: number;
  /** Verifications running at once; more are refused, not queued. */
  maxConcurrent?: number;
  /** How long /v1/status and /v1/anchors answers are reused. */
  cacheMs?: number;
  /**
   * Websites allowed to call the API from a browser, e.g. "https://explorer.example".
   * "*" allows every website. Empty (the default): browsers may not call it at all;
   * servers are not affected.
   */
  corsOrigins?: readonly string[];
  log?: (message: string) => void;
}

/** A problem with the request or the service, sent to the caller as is. */
class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_CACHED_RESULTS = 1000;

/**
 * Read-only HTTP API over the verifier, described in docs/openapi.json. Callers
 * trust whoever runs it; people who do not want to should use the CLI, which
 * checks for itself. A MISMATCH is an answer (HTTP 200); failing to check is an error.
 */
export function createApi(ctx: VerifyContext, opts: ApiOptions): Server {
  const maxHeaders = opts.maxHeaders ?? 20_000;
  const maxConcurrent = opts.maxConcurrent ?? 4;
  const cacheMs = opts.cacheMs ?? 5_000;
  const log = opts.log ?? console.error;
  const corsOrigins = new Set(opts.corsOrigins ?? []);

  // Only VERIFIED is kept: it was proven against a final anchor, which cannot change.
  const verified = new Map<string, RangeResult>();
  const running = new Map<string, Promise<RangeResult>>();
  const recent = new Map<string, { until: number; value: Promise<unknown> }>();

  function reuse<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = recent.get(key);
    if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
    const value = load();
    recent.set(key, { until: Date.now() + cacheMs, value });
    value.catch(() => recent.delete(key));
    return value;
  }

  function check(from: bigint, to: bigint): Promise<RangeResult> {
    const key = `${from}-${to}`;
    const known = verified.get(key);

    if (known) return Promise.resolve(known);

    const same = running.get(key);

    if (same) return same;
    if (running.size >= maxConcurrent)
      throw new ApiError(
        503,
        "BUSY",
        "Too many checks are running. Try again in a few seconds.",
      );

    const job = verifyRange(
      {
        ...ctx,
        onProgress: (_block, target) => {
          if (target - from >= BigInt(maxHeaders)) throw tooLarge();
        },
      },
      from,
      to,
    )
      .then((r) => {
        if (r.status === "VERIFIED") {
          if (verified.size >= MAX_CACHED_RESULTS)
            verified.delete(verified.keys().next().value!);
          verified.set(key, r);
        }
        return r;
      })
      .finally(() => running.delete(key));
    running.set(key, job);
    return job;
  }

  const tooLarge = () =>
    new ApiError(
      422,
      "TOO_MANY_BLOCKS",
      `This check needs more than ${maxHeaders} blocks. Ask for a smaller range, or use the rox-verify command line tool.`,
    );

  async function verify(from: bigint, to: bigint, hash: string | null) {
    if (to < from) throw bad("'to' must not be lower than 'from'");

    if (hash !== null && !/^0x[0-9a-fA-F]{64}$/.test(hash))
      throw bad("'hash' must be 0x followed by 64 hex characters");

    if (to - from >= BigInt(maxHeaders)) throw tooLarge();

    const r = await check(from, to);

    const matched = r.status === "VERIFIED" || r.status === "PENDING";
    
    const wrongHash =
      matched &&
      hash !== null &&
      hash.toLowerCase() !== r.blockHash!.toLowerCase();
    return {
      status: wrongHash ? "WRONG_HASH" : r.status,
      verified: r.status === "VERIFIED" && !wrongHash,
      from: Number(from),
      to: Number(to),
      blockHash: r.blockHash ?? null,
      anchor: r.anchor
        ? {
            seq: Number(r.anchor.seq),
            blockNumber: Number(r.anchor.blockNumber),
            blockHash: r.anchor.blockHash,
          }
        : null,
      headersChecked: Number(r.headersChecked),
      ...(r.status === "NOT_YET_ANCHORED"
        ? {
            lastAnchoredBlock:
              r.lastAnchoredBlock === undefined
                ? null
                : Number(r.lastAnchoredBlock),
          }
        : {}),
      ...(r.mismatch
        ? {
            mismatch: {
              block: Number(r.mismatch.block),
              reason: r.mismatch.reason,
            },
          }
        : {}),
      contract: opts.contract,
    };
  }

  const status = () =>
    reuse("status", async () => {
      const latest = await ctx.anchors.snapshot("latest");
      if (!latest) throw new Error("no contract at the configured address");
      const finalized = await ctx.anchors.snapshot("finalized");
      return {
        contract: opts.contract,
        roxChainId: Number(latest.roxChainId),
        roxGenesisHash: latest.roxGenesisHash,
        anchors: Number(latest.nextSeq),
        lastAnchoredBlock: latest.hasAnchor
          ? Number(latest.lastBlockNumber)
          : null,
        lastFinalBlock: finalized?.hasAnchor
          ? Number(finalized.lastBlockNumber)
          : null,
      };
    });

  const anchors = (limit: number) =>
    reuse(`anchors:${limit}`, async () => {
      const latest = await ctx.anchors.snapshot("latest");
      if (!latest) throw new Error("no contract at the configured address");
      const finalized = await ctx.anchors.snapshot("finalized");
      if (!latest.hasAnchor) return { contract: opts.contract, anchors: [] };
      const last = latest.nextSeq - 1n;
      const first = last - BigInt(limit) + 1n;
      const list = await ctx.anchors.anchors(
        first < 0n ? 0n : first,
        last,
        latest.baseBlock,
      );
      return {
        contract: opts.contract,
        anchors: list.reverse().map((a) => ({
          seq: Number(a.seq),
          blockNumber: Number(a.blockNumber),
          blockHash: a.blockHash,
          anchorHash: a.anchorHash,
          final: a.seq < (finalized?.nextSeq ?? 0n),
        })),
      };
    });

  async function route(url: URL): Promise<unknown> {
    const q = url.searchParams;
    const one = /^\/v1\/blocks\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const n = blockNumber(one[1]!, "the block");
      return verify(n, n, q.get("hash"));
    }
    switch (url.pathname) {
      case "/v1/range":
        return verify(
          blockNumber(q.get("from"), "'from'"),
          blockNumber(q.get("to"), "'to'"),
          q.get("hash"),
        );
      case "/v1/anchors": {
        const limit = q.get("limit") ?? "20";
        if (!/^\d{1,3}$/.test(limit) || +limit < 1 || +limit > 100)
          throw bad("'limit' must be between 1 and 100");
        return anchors(+limit);
      }
      case "/v1/status":
        return status();
      case "/health":
        return { ok: true };
    }
    throw new ApiError(404, "NOT_FOUND", "No such endpoint.");
  }

  /** Read-only and without cookies, so allowing a website exposes nothing it could not fetch itself. */
  function allowBrowser(
    origin: string | undefined,
    res: ServerResponse,
  ): boolean {
    if (corsOrigins.has("*")) {
      res.setHeader("access-control-allow-origin", "*");
      return true;
    }
    if (corsOrigins.size === 0) return false;
    res.setHeader("vary", "origin");
    if (origin === undefined || !corsOrigins.has(origin)) return false;
    res.setHeader("access-control-allow-origin", origin);
    return true;
  }

  return createServer(async (req, res) => {
    const browserAllowed = allowBrowser(req.headers.origin, res);
    if (req.method === "OPTIONS" && browserAllowed) {
      res.setHeader("access-control-allow-methods", "GET");
      res.setHeader("access-control-allow-headers", "content-type");
      res.statusCode = 204;
      res.end();
      return;
    }
    try {
      if (req.method !== "GET")
        throw new ApiError(405, "METHOD_NOT_ALLOWED", "Only GET is supported.");
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://api");
      } catch {
        throw bad("the URL is not valid");
      }
      send(res, 200, await route(url));
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 503) res.setHeader("retry-after", "5");
        send(res, e.status, { error: e.code, message: e.message });
        return;
      }
      // The detail may describe our RPC providers: log it, do not send it.
      log(`${req.url}: ${(e as Error).message}`);
      send(res, 502, {
        error: "COULD_NOT_CHECK",
        message:
          "RoxChain or Base could not be read. This says nothing about the blocks. Try again later.",
      });
    }
  });
}

const bad = (message: string) => new ApiError(400, "BAD_REQUEST", message);

function blockNumber(text: string | null, name: string): bigint {
  if (text === null || !/^\d{1,15}$/.test(text))
    throw bad(`${name} must be a whole block number`);
  return BigInt(text);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}
