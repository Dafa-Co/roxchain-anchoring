/**
 * Print who signs RoxChain blocks and where that changed, in the format of
 * ROX_VALIDATORS.
 *
 *   node tools/list-validators.ts --rpc https://<roxchain-rpc>
 *
 * The answer comes from the node being asked, so it proves nothing by itself:
 * compare it with the records of whoever runs the validators before using it.
 *
 * Looks at every `--step`th block and then finds the exact block of each
 * change. A change that was undone within one step is missed; --step 1 reads all.
 */
import { parseArgs } from "node:util";
import { JsonRpc, headerValidators } from "../packages/core/src/index.ts";

const { values } = parseArgs({
  options: {
    rpc: { type: "string", default: "http://127.0.0.1:18545" },
    step: { type: "string", default: "1000" },
  },
});
const step = BigInt(values.step);
if (step < 1n) throw new Error("--step must be at least 1");

const rpc = new JsonRpc(values.rpc);
const head = await rpc.blockNumber();
const key = (validators: string[]) => [...validators].sort().join(",");
const at = async (n: bigint) => key(headerValidators(await rpc.header(n)));

const samples: bigint[] = [];
for (let n = 1n; n < head; n += step) samples.push(n);
samples.push(head);

const sets: { from: bigint; validators: string }[] = [];
let previous: { block: bigint; validators: string } | undefined;
for (let i = 0; i < samples.length; i += 50) {
  const chunk = samples.slice(i, i + 50);
  const headers = await rpc.batch<Parameters<typeof headerValidators>[0]>(
    chunk.map((n) => ({ method: "eth_getBlockByNumber", params: ["0x" + n.toString(16), false] })),
  );
  for (const [j, h] of headers.entries()) {
    const block = chunk[j]!;
    if (h === null) throw new Error(`block ${block} not found`);
    const validators = key(headerValidators(h));
    if (!previous) sets.push({ from: 0n, validators });
    else if (validators !== previous.validators) {
      // There may be several changes between two samples: find each in turn.
      let low: { block: bigint; validators: string } = previous;
      while (low.validators !== validators) {
        let same = low.block;
        let changed = block;
        while (changed - same > 1n) {
          const middle = (same + changed) / 2n;
          if ((await at(middle)) === low.validators) same = middle;
          else changed = middle;
        }
        low = { block: changed, validators: await at(changed) };
        sets.push({ from: low.block, validators: low.validators });
      }
    }
    previous = { block, validators };
  }
}
console.error(`read ${samples.length} blocks from 1 to ${head}, found ${sets.length} set(s)`);
for (const s of sets) console.error(`  from block ${s.from}: ${s.validators.split(",").length} validators`);
console.error("Confirm this with whoever runs the validators before using it.");
console.log(`ROX_VALIDATORS=${sets.map((s) => `${s.from}:${s.validators}`).join(";")}`);
