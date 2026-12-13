/**
 * Fetch real headers from a RoxChain (Besu QBFT) RPC, recompute
 * every block hash locally with the SPEC §3 rule, and write test vectors.
 *
 *   node tools/collect-vectors.ts --rpc http://127.0.0.1:18545 --from 0 --count 25 --out test-vectors/devnet-1337.json
 *
 * Exit code 1 if any recomputed hash differs from the node's hash.
 * Only public header data is read and written; no keys are involved.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  JsonRpc,
  computeQbftBlockHash,
  extraDataForOnchainHash,
  qbftHeaderRlp,
  walkHeaders,
  windowRoot,
} from "../packages/core/src/index.ts";

const { values } = parseArgs({
  options: {
    rpc: { type: "string", default: "http://127.0.0.1:18545" },
    from: { type: "string", default: "0" },
    count: { type: "string", default: "25" },
    out: { type: "string" },
  },
});

const rpc = new JsonRpc(values.rpc!);
const chainId = await rpc.chainId();
const head = await rpc.blockNumber();
const from = BigInt(values.from!);
const to =
  from + BigInt(values.count!) - 1n <= head
    ? from + BigInt(values.count!) - 1n
    : head;
const headers = await rpc.headers(from, to);

let mismatches = 0;
const blocks = headers.map((h) => {
  const recomputed = computeQbftBlockHash(h);
  const ok = recomputed.toLowerCase() === h.hash.toLowerCase();
  if (!ok) mismatches++;
  console.log(
    `${ok ? "OK " : "BAD"} block ${BigInt(h.number)} rpc=${h.hash} recomputed=${recomputed}`,
  );
  return {
    header: h,
    onchainExtraData:
      BigInt(h.number) === 0n
        ? h.extraData
        : extraDataForOnchainHash(h.extraData),
    headerRlp: qbftHeaderRlp(h),
    expectedHash: h.hash,
  };
});

let linkError: string | undefined;
try {
  const fetched = { headers: async (a: bigint, b: bigint) => headers.slice(Number(a - from), Number(b - from) + 1) };
  for await (const _ of walkHeaders(fetched, from, to));
} catch (e) {
  linkError = (e as Error).message;
}
console.log(`chain link check over ${headers.length} headers: ${linkError ? `FAILED: ${linkError}` : "OK"}`);

const root = windowRoot(
  headers.map((h) => ({ number: BigInt(h.number), hash: h.hash })),
);

if (values.out) {
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(
    values.out,
    JSON.stringify(
      {
        description:
          "Besu QBFT headers with locally recomputed on-chain block hashes (SPEC §3) and the window root (SPEC §4) over all of them.",
        source: {
          chainId: chainId.toString(),
          from: from.toString(),
          to: to.toString(),
          collectedAt: new Date().toISOString(),
        },
        windowRoot: root,
        blocks,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`wrote ${values.out}`);
}

if (mismatches > 0 || linkError) {
  console.error(`${mismatches} hash mismatch(es)`);
  process.exit(1);
}
console.log(
  `all ${blocks.length} block hashes reproduced (chain ${chainId}, blocks ${from}..${to})`,
);
