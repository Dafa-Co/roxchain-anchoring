/**
 * Relayer entry point.
 *
 *   node packages/relayer/src/main.ts --dry-run   build and print the next anchor, send nothing
 *   node packages/relayer/src/main.ts             run the loop (needs ANCHORING_ENABLED=true)
 */
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Alerter, AnchorReader, JsonRpc } from "@roxchain-anchor/core";
import { buildAnchor, planWindow, verifyTip } from "./builder.ts";
import { loadConfig } from "./config.ts";
import type { RelayerConfig } from "./config.ts";
import { CustodySigner } from "./custody-signer.ts";
import { startHttp } from "./http.ts";
import { Relayer, checkSetup } from "./relayer.ts";
import type { AnchorSigner } from "./signer.ts";
import { PgStore } from "./store.ts";

function createSigner(config: RelayerConfig): AnchorSigner {
  if (!config.custody) {
    throw new Error(
      "CUSTODY_API_URL, CUSTODY_API_KEY and CUSTODY_WALLET_ID are required to submit anchors",
    );
  }
  return new CustodySigner(config.custody);
}

async function dryRun(
  config: RelayerConfig,
  rox: JsonRpc,
  anchors: AnchorReader,
): Promise<void> {
  const snap = await checkSetup(rox, anchors, config);
  const head = await rox.blockNumber();
  const lastAnchored = snap.hasAnchor ? snap.lastBlockNumber : null;
  const plan = planWindow({
    head,
    lastAnchored,
    safetyMargin: config.safetyMargin,
    maxWindow: config.maxWindow,
  });
  if (!plan) {
    console.log(
      `nothing to anchor: RoxChain is at block ${head}, block ${lastAnchored ?? "none"} is anchored`,
    );
    return;
  }
  const seq = snap.nextSeq - 1n;
  const previous = snap.hasAnchor
    ? (await anchors.anchors(seq, seq, snap.baseBlock))[0]!
    : null;
  const tipHash = config.validators.length
    ? await verifyTip(rox, plan.tip, config.validators, snap.roxGenesisHash)
    : null;
  const built = await buildAnchor(rox, plan, previous, tipHash);
  console.log(`dry run, nothing was sent. Next anchor for ${anchors.address}:`);
  console.log(`  seq          ${built.seq}`);
  console.log(
    `  blocks       ${plan.from} to ${plan.tip}${plan.behind ? " (catching up)" : ""}, all headers verified`,
  );
  console.log(
    `  signatures   ${tipHash ? "a quorum of the trusted validators signed the last block" : "NOT CHECKED: set ROX_VALIDATORS"}`,
  );
  console.log(`  blockHash    ${built.blockHash}`);
  console.log(`  windowRoot   ${built.windowRoot}`);
  console.log(`  submitter    ${snap.submitter}`);
  console.log(`  callData     ${built.callData}`);
}

async function run(
  config: RelayerConfig,
  rox: JsonRpc,
  anchors: AnchorReader,
): Promise<void> {
  if (!config.enabled)
    throw new Error(
      "anchoring is off: set ANCHORING_ENABLED=true to submit anchors",
    );
  const signer = createSigner(config);
  if (!config.validators.length)
    throw new Error("ROX_VALIDATORS is required to submit anchors");
  if (!config.databaseUrl) throw new Error("DATABASE_URL is required");
  await checkSetup(rox, anchors, config);

  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const)
    process.once(s, () => stop.abort());
  const store = await PgStore.open(
    config.databaseUrl,
    `${config.baseChainId}:${config.contract.toLowerCase()}`,
    (e) => {
      console.error(`lost the single-instance lock: ${e.message}`);
      process.exit(1);
    },
  );
  const alerter = new Alerter("roxchain-anchor relayer", {
    webhookUrl: config.alertWebhookUrl,
  });
  const relayer = new Relayer({
    rox,
    anchors,
    store,
    signer,
    alerter,
    settings: config,
  });
  // Building a full catch-up window can take a while, so allow long ticks before calling it stale.
  const server = startHttp(relayer.state, {
    host: config.httpHost,
    port: config.httpPort,
    staleAfterMs: 15 * 60_000,
  });
  while (!stop.signal.aborted) {
    await relayer.tick();
    await sleep(config.pollMs, undefined, { signal: stop.signal }).catch(
      () => {},
    );
  }
  server.close();
  await store.close();
}

try {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false } },
  });
  const config = loadConfig(process.env);
  const rox = new JsonRpc(config.roxRpcUrl);
  const base = new JsonRpc(config.baseRpcUrl);
  const baseChainId = await base.chainId();
  if (baseChainId !== config.baseChainId) {
    throw new Error(
      `BASE_RPC_URL is on chain ${baseChainId}, BASE_CHAIN_ID is ${config.baseChainId}`,
    );
  }
  const anchors = new AnchorReader(base, config.contract);
  await (values["dry-run"] ? dryRun : run)(config, rox, anchors);
} catch (e) {
  console.error(`relayer: ${(e as Error).message}`);
  process.exitCode = 1;
}
