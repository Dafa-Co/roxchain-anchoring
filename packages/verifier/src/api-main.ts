/** Verification API entry point. Settings come from the environment; see README. */
import { AnchorReader, JsonRpc } from "@roxchain-anchor/core";
import { createApi } from "./api.ts";

const env = (name: string): string => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const int = (name: string, fallback: number): number => {
  const v = process.env[name]?.trim() || String(fallback);
  if (!/^[1-9]\d{0,8}$/.test(v))
    throw new Error(`${name} must be a whole number above 0`);
  return Number(v);
};

/** "*", or a comma-separated list of origins such as https://explorer.example. */
function corsOrigins(): string[] {
  const list = (process.env.API_CORS_ORIGIN ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  for (const o of list) {
    if (o === "*") continue;
    let origin: string | undefined;
    try {
      const url = new URL(o);
      if (url.protocol === "https:" || url.protocol === "http:") origin = url.origin;
    } catch {}
    if (origin !== o)
      throw new Error(
        `API_CORS_ORIGIN: "${o}" is not an origin such as https://explorer.example (no path, no trailing slash)`,
      );
  }
  return list;
}

try {
  const rox = new JsonRpc(env("ROX_RPC_URL"));
  const anchors = new AnchorReader(
    new JsonRpc(env("BASE_RPC_URL")),
    env("ANCHOR_CONTRACT"),
  );
  const host = process.env.API_HOST?.trim() || "127.0.0.1";
  const port = int("API_PORT", 8080);
  const server = createApi(
    { rox, anchors },
    {
      contract: anchors.address,
      maxHeaders: int("API_MAX_HEADERS", 20_000),
      maxConcurrent: int("API_MAX_CONCURRENT", 4),
      corsOrigins: corsOrigins(),
    },
  );
  // Fail at start, not on the first request, if a setting points to the wrong network.
  const snap = await anchors.snapshot("latest");
  if (!snap)
    throw new Error(
      "there is no contract at ANCHOR_CONTRACT on this Base network",
    );
  const chainId = await rox.chainId();
  if (chainId !== snap.roxChainId)
    throw new Error(
      `ROX_RPC_URL is on chain ${chainId}, the contract anchors chain ${snap.roxChainId}`,
    );
  server.on("error", (e) => {
    console.error(`verify API: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, host, () =>
    console.log(
      `verify API on http://${host}:${port}, contract ${anchors.address}`,
    ),
  );
  for (const s of ["SIGINT", "SIGTERM"] as const)
    process.once(s, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(0), 10_000).unref();
    });
} catch (e) {
  console.error(`verify API: ${(e as Error).message}`);
  process.exitCode = 1;
}
