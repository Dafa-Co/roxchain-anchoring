import type { RpcBlockHeader } from "./qbft.ts";

export interface JsonRpcOptions {
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Extra tries after a network error, timeout, 429/5xx or rate-limit reply. */
  retries?: number;
  /** First retry delay; doubles on each retry. */
  retryDelayMs?: number;
}

/** The node answered with a JSON-RPC error. */
export class RpcError extends Error {
  readonly code: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

/** The node could not be reached or gave an unusable reply. */
export class RpcTransportError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "RpcTransportError";
    this.retryable = retryable;
  }
}

interface RpcReply {
  id: number | null;
  result?: unknown;
  error?: { code?: number; message: string };
}

// Rate limits, plus load-balanced nodes that have not seen a recent block yet.
const RETRYABLE_CODES = new Set([429, -32005, -32016]);
const RETRYABLE_MESSAGE =
  /rate limit|too many requests|header not found|unknown block/i;

function isRetryable(e: unknown): boolean {
  if (e instanceof RpcTransportError) return e.retryable;
  if (e instanceof RpcError) {
    return (
      (e.code !== undefined && RETRYABLE_CODES.has(e.code)) ||
      RETRYABLE_MESSAGE.test(e.message)
    );
  }
  return false;
}

/**
 * Tiny JSON-RPC client for reading RoxChain headers. Deliberately not an
 * ethers provider: we need the raw header fields exactly as Besu returns them,
 * and batch requests for walking ranges. Only used for reads, so retrying is
 * always safe. Errors name the host only: RPC URLs often contain API keys.
 */
export class JsonRpc {
  readonly url: string;
  readonly host: string;
  private id = 0;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  constructor(url: string, opts: JsonRpcOptions = {}) {
    this.url = url;
    this.host = new URL(url).host;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.retries = opts.retries ?? 3;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
  }

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const [result] = await this.batch<T>([{ method, params }]);
    return result!;
  }

  async batch<T>(
    calls: readonly { method: string; params: unknown[] }[],
  ): Promise<T[]> {
    if (calls.length === 0) return [];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.batchOnce<T>(calls);
      } catch (e) {
        if (attempt >= this.retries || !isRetryable(e)) throw e;
        const delay = this.retryDelayMs * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async batchOnce<T>(
    calls: readonly { method: string; params: unknown[] }[],
  ): Promise<T[]> {
    const body = calls.map((c) => ({
      jsonrpc: "2.0",
      id: ++this.id,
      method: c.method,
      params: c.params,
    }));
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      const cause =
        (e as Error).name === "TimeoutError" ? "timed out" : "failed";
      throw new RpcTransportError(`RPC request to ${this.host} ${cause}`, true);
    }
    if (!res.ok) {
      throw new RpcTransportError(
        `RPC HTTP ${res.status} from ${this.host}`,
        res.status === 429 || res.status >= 500,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RpcTransportError(
        `RPC ${this.host} did not return JSON`,
        false,
      );
    }
    // A node may reject a whole batch with one error object instead of an array.
    if (!Array.isArray(parsed)) {
      const error = (parsed as RpcReply | null)?.error;
      if (error) {
        throw new RpcError(`RPC batch failed: ${error.message}`, error.code);
      }
      throw new RpcTransportError(
        `RPC ${this.host} gave an unexpected reply`,
        false,
      );
    }
    const byId = new Map((parsed as RpcReply[]).map((r) => [r.id, r]));
    return body.map((b) => {
      const r = byId.get(b.id);
      if (!r) {
        throw new RpcTransportError(`RPC missing reply for ${b.method}`, true);
      }
      if (r.error) {
        throw new RpcError(
          `RPC ${b.method} failed: ${r.error.message}`,
          r.error.code,
        );
      }
      return r.result as T;
    });
  }

  async chainId(): Promise<bigint> {
    return BigInt(await this.call<string>("eth_chainId"));
  }

  async blockNumber(): Promise<bigint> {
    return BigInt(await this.call<string>("eth_blockNumber"));
  }

  async header(number: bigint): Promise<RpcBlockHeader> {
    const h = await this.call<RpcBlockHeader | null>("eth_getBlockByNumber", [
      "0x" + number.toString(16),
      false,
    ]);
    if (h === null) throw new Error(`block ${number} not found`);
    return h;
  }

  /** Headers [from, to] inclusive, ascending, fetched in batches. */
  async headers(
    from: bigint,
    to: bigint,
    batchSize = 100,
  ): Promise<RpcBlockHeader[]> {
    const out: RpcBlockHeader[] = [];
    for (let start = from; start <= to; start += BigInt(batchSize)) {
      const end =
        start + BigInt(batchSize) - 1n < to
          ? start + BigInt(batchSize) - 1n
          : to;
      const calls = [];
      for (let n = start; n <= end; n++) {
        calls.push({
          method: "eth_getBlockByNumber",
          params: ["0x" + n.toString(16), false],
        });
      }
      const res = await this.batch<RpcBlockHeader | null>(calls);
      res.forEach((h, i) => {
        if (h === null) throw new Error(`block ${start + BigInt(i)} not found`);
        out.push(h);
      });
    }
    return out;
  }
}
