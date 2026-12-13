import { getAddress } from "ethers";

export interface RelayerConfig {
  enabled: boolean;
  roxRpcUrl: string;
  roxChainId: bigint;
  baseRpcUrl: string;
  baseChainId: bigint;
  contract: string;
  intervalMs: number;
  safetyMargin: bigint;
  maxWindow: bigint;
  pollMs: number;
  stuckAfterMs: number;
  lagAfterMs: number;
  databaseUrl: string | undefined;
  httpHost: string;
  httpPort: number;
  alertWebhookUrl: string | undefined;
  /** Undefined unless all CUSTODY_* variables are set; only needed to submit. */
  custody: { apiUrl: string; apiKey: string; walletId: number } | undefined;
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
    intervalMs: intervalMin * 60_000,
    safetyMargin: BigInt(int("SAFETY_MARGIN", 2, 0)),
    maxWindow: BigInt(int("MAX_WINDOW", 10_000)),
    pollMs: int("POLL_SECONDS", 10) * 1000,
    stuckAfterMs: int("STUCK_AFTER_MIN", 15) * 60_000,
    // Base needs roughly 15 to 20 minutes to finalize, on top of the interval.
    lagAfterMs: int("LAG_AFTER_MIN", intervalMin * 3 + 30) * 60_000,
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    httpHost: env.HTTP_HOST?.trim() || "127.0.0.1",
    httpPort: int("HTTP_PORT", 9464),
    alertWebhookUrl: env.ALERT_WEBHOOK_URL?.trim() || undefined,
    custody,
  };
  if (problems.length)
    throw new Error(`invalid configuration:\n  ${problems.join("\n  ")}`);
  return config;
}
