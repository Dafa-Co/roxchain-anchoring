import { IdempotencyConflict } from "./signer.ts";
import type { AnchorSigner, Submission, SubmissionStatus } from "./signer.ts";

export interface CustodySignerOptions {
  /** e.g. http://rox.localhost:4000/api/integration */
  apiUrl: string;
  apiKey: string;
  /** The vault's native-coin (ETH) wallet on Base. */
  walletId: number;
  timeoutMs?: number;
}

interface CustodyTransaction {
  id: number | string;
  status: string;
  transactionHash?: string | null;
  errorMessage?: string | null;
}

/** RoxCustody refused a request. `status` is the HTTP status. */
export class CustodyApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CustodyApiError";
    this.status = status;
  }
}

/**
 * COMPLETED means a successful receipt, not finality. Anything not listed is `unknown`.
 * The failed ones are final in RoxCustody: a finished transaction is never updated again.
 */
const STATES = new Map<string, SubmissionStatus["state"]>(
  Object.entries({
    PENDING: "pending",
    BROADCASTING: "broadcast",
    COMPLETED: "mined",
    REJECTED: "failed",
    ERROR: "failed",
    INSUFFICIENTGASFEES: "failed",
    BLOCKCHAINREJECTED: "failed",
    CANCELLED: "failed",
  } as const),
);

const FINISHED = [
  "COMPLETED",
  "BLOCKCHAINREJECTED",
  "ERROR",
  "INSUFFICIENTGASFEES",
  "CANCELLED",
  "REJECTED",
];

export function mapCustodyStatus(t: CustodyTransaction): SubmissionStatus {
  const state = STATES.get(t.status) ?? "unknown";
  return {
    state,
    txHash: t.transactionHash || undefined,
    detail: t.errorMessage ? `${t.status}: ${t.errorMessage}` : t.status,
  };
}

const RENEW_BEFORE_MS = 2 * 60_000;

/**
 * Signs and sends anchors through the RoxCustody integration API.
 *
 * The API key is exchanged for an access token that lives 30 minutes. Each
 * exchange cancels the previous token, and custody DELETES the API key if a
 * cancelled token is ever used. So one API key must belong to exactly one
 * running relayer, and requests here run strictly one at a time.
 */
export class CustodySigner implements AnchorSigner {
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly walletId: number;
  private readonly timeoutMs: number;
  private token: { value: string; expiresAt: number } | undefined;
  private walletAddress: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: CustodySignerOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.walletId = opts.walletId;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /**
   * RoxCustody returns the stored transaction for a known key and the same
   * call, whatever its status, before checking fees or sending anything; a key
   * with a different call answers 409 (contract-calls.service.ts,
   * checkEarlyIdempotency).
   */
  async submit(req: {
    to: string;
    callData: string;
    idempotencyKey: string;
  }): Promise<Submission> {
    let contractCall: CustodyTransaction | undefined;
    try {
      ({ contractCall } = await this.request<{
        contractCall: CustodyTransaction;
      }>("POST", "/contract-calls/evm", {
        walletId: this.walletId,
        contractAddress: req.to,
        callData: req.callData,
        idempotencyKey: req.idempotencyKey,
      }));
    } catch (e) {
      if (e instanceof CustodyApiError && e.status === 409)
        throw new IdempotencyConflict(e.message);
      throw e;
    }
    if (contractCall?.id === undefined)
      throw new Error(
        "RoxCustody accepted the call but returned no transaction id",
      );
    return { id: String(contractCall.id), status: mapCustodyStatus(contractCall) };
  }

  /** The wallet belongs to the relayer alone, so any unfinished transaction from it is ours. */
  async hasUnfinished(): Promise<boolean> {
    const query = new URLSearchParams({
      "filters[walletId]": String(this.walletId),
      "filters[status]": `notin(${FINISHED.join(",")})`,
      limit: "1",
    });
    const { data } = await this.request<{ data?: unknown[] }>(
      "GET",
      `/transactions?${query}`,
    );
    if (!Array.isArray(data))
      throw new Error("RoxCustody returned no transaction list");
    return data.length > 0;
  }

  /** Asked from custody, not from configuration, so a wrong wallet id is noticed. */
  async address(): Promise<string> {
    this.walletAddress ??= await this.readAddress();
    return this.walletAddress;
  }

  private async readAddress(): Promise<string> {
    const reply = await this.request<{ data?: { publicAddress?: string } }>(
      "GET",
      `/wallets/${this.walletId}`,
    );
    const address = reply.data?.publicAddress;
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new Error(
        `RoxCustody returned no EVM address for wallet ${this.walletId}`,
      );
    }
    return address;
  }

  private request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const run = this.queue.then(() => this.authorized<T>(method, path, body));
    this.queue = run.catch(() => {});
    return run;
  }

  private async authorized<T>(
    method: string,
    path: string,
    body: unknown,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (!this.token || Date.now() > this.token.expiresAt - RENEW_BEFORE_MS)
        await this.renewToken();
      try {
        return await this.http<T>(method, path, body, this.token!.value);
      } catch (e) {
        // 498: expired. 401: not accepted. Never send the same token again.
        const rejected =
          e instanceof CustodyApiError &&
          (e.status === 401 || e.status === 498);
        if (rejected) this.token = undefined;
        if (!rejected || attempt > 0) throw e;
      }
    }
  }

  private async renewToken(): Promise<void> {
    this.token = undefined;
    try {
      const { data } = await this.http<{
        data: { accessToken: string; expiresAt: number };
      }>("POST", "/auth/generate-tokens", { apiKey: this.apiKey });
      this.token = {
        value: data.accessToken,
        expiresAt: Number(data.expiresAt),
      };
    } catch (e) {
      if (e instanceof CustodyApiError && e.status === 400) {
        throw new CustodyApiError(
          400,
          "RoxCustody rejected the API key. If it worked before, it was revoked: check that no other process uses it",
        );
      }
      throw e;
    }
  }

  private async http<T>(
    method: string,
    path: string,
    body: unknown,
    token?: string,
  ): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.apiUrl + path, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token ? { "x-access-token": token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw new Error(
        `RoxCustody ${path} ${(e as Error).name === "TimeoutError" ? "timed out" : "could not be reached"}`,
      );
    }
    let parsed: { message?: string } | undefined;
    try {
      parsed = JSON.parse(text);
    } catch {
      // an HTML error page from a proxy, for example
    }
    if (!res.ok)
      throw new CustodyApiError(
        res.status,
        `RoxCustody ${path} answered ${res.status}: ${parsed?.message ?? "no message"}`,
      );
    if (!parsed) throw new Error(`RoxCustody ${path} did not return JSON`);
    return parsed as T;
  }
}
