import { getAddress } from "ethers";
import type { ValidatorSet } from "@roxchain-anchor/core";

export interface RelayerConfig {
  enabled: boolean;
  roxRpcUrl: string;
  roxChainId: bigint;
  baseRpcUrl: string;
  baseChainId: bigint;
  contract: string;
  /** ANCHOR_INTERVAL_MIN: one anchor per epoch of this length. */
  epochSeconds: number;
  safetyMargin: bigint;
  maxWindow: bigint;
  /** RoxChain requests in flight at once while building a window. */
  fetchAhead: number;
  pollMs: number;
  stuckAfterMs: number;
  lagAfterMs: number;
  /** Where the single-instance lease lives; on a volume that every relayer for this contract would share. */
  lockFile: string;
  httpHost: string;
  httpPort: number;
  alertWebhookUrl: string | undefined;
  /** Who may sign RoxChain blocks. Empty if not set; needed to submit. */
  validators: ValidatorSet[];
  /** Undefined unless all CUSTODY_* variables are set; only needed to submit. */
  custody: { apiUrl: string; apiKey: string; walletId: number } | undefined;
}

/**
 * `<first block>:<address>,<address>;<first block>:...`, one entry for each time
 * the validators changed. A mistake here must not pass, so nothing is guessed.
 */
export function parseValidators(text: string): ValidatorSet[] {

  const sets = text.split(";").map((entry) => {

    const match = /^\s*(\d+)\s*:(.+)$/s.exec(entry);
    if (!match) throw new Error("expected <first block>:<address>,<address>");

    const validators = match[2]!.split(",").map((a) => getAddress(a.trim()));

    if (new Set(validators).size !== validators.length)
      throw new Error("an address is listed twice in one set");

    return { from: BigInt(match[1]!), validators };
  });

  if (sets.some((s, i) => i > 0 && s.from <= sets[i - 1]!.from))
    throw new Error("the first blocks must be ascending");

  return sets;
}

/** Read configuration from the environment; reports every problem at once. */
export function loadConfig(
  env: Record<string, string | undefined>,
): RelayerConfig {

  const problems: string[] = [];

  const text = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is required`);
    return v ?? "";
  };

  const url = (name: string): string => {
    const v = text(name);
    if (v && !/^https?:\/\/./.test(v))
      problems.push(`${name} must be an http(s) URL`);
    return v;
  };

  const int = (name: string, fallback?: number, min = 1): number => {
    const v =
      env[name]?.trim() ||
      (fallback === undefined ? text(name) : String(fallback));

    const n = Number(v);
    if (v && (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < min)) {
      problems.push(`${name} must be a whole number of at least ${min}`);
      return min;
    }
    
    return n;
  };
  let contract = text("ANCHOR_CONTRACT");
  try {
    if (contract) contract = getAddress(contract);
  } catch {
    problems.push("ANCHOR_CONTRACT is not a valid address");
  }
  let validators: ValidatorSet[] = [];
  try {
    const v = env.ROX_VALIDATORS?.trim();
    if (v) validators = parseValidators(v);
  } catch (e) {
    problems.push(`ROX_VALIDATORS is not valid: ${(e as Error).message}`);
  }
  const custodyVars = [
    "CUSTODY_API_URL",
    "CUSTODY_API_KEY",
    "CUSTODY_WALLET_ID",
  ];
  const custody = custodyVars.some((name) => env[name]?.trim())
    ? {
        apiUrl: url("CUSTODY_API_URL"),
        apiKey: text("CUSTODY_API_KEY"),
        walletId: int("CUSTODY_WALLET_ID"),
      }
    : undefined;
  const intervalMin = int("ANCHOR_INTERVAL_MIN", 10);
  const config: RelayerConfig = {
    enabled: env.ANCHORING_ENABLED?.trim() === "true",
    roxRpcUrl: url("ROX_RPC_URL"),
    roxChainId: BigInt(int("ROX_CHAIN_ID")),
    baseRpcUrl: url("BASE_RPC_URL"),
    baseChainId: BigInt(int("BASE_CHAIN_ID")),
    contract,
    epochSeconds: intervalMin * 60,
    safetyMargin: BigInt(int("SAFETY_MARGIN", 0, 0)),
    maxWindow: BigInt(int("MAX_WINDOW", 1_000)),
    // 4 measured about 3.6x faster than 1 on the public node; 8 adds only ~10%.
    fetchAhead: int("FETCH_AHEAD", 4),
    pollMs: int("POLL_SECONDS", 10) * 1000,
    stuckAfterMs: int("STUCK_AFTER_MIN", 15) * 60_000,
    // Base needs roughly 15 to 20 minutes to finalize, on top of the interval.
    lagAfterMs: int("LAG_AFTER_MIN", intervalMin * 3 + 30) * 60_000,
    lockFile: env.LOCK_FILE?.trim() || "relayer.lock",
    httpHost: env.HTTP_HOST?.trim() || "127.0.0.1",
    httpPort: int("HTTP_PORT", 9464),
    alertWebhookUrl: env.ALERT_WEBHOOK_URL?.trim() || undefined,
    validators,
    custody,
  };
  if (config.fetchAhead > 64) problems.push("FETCH_AHEAD must be at most 64");
  if (problems.length)
    throw new Error(`invalid configuration:\n  ${problems.join("\n  ")}`);
  return config;
}
