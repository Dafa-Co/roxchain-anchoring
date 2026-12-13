import { AnchorReader, JsonRpc } from "@roxchain-anchor/core";
import { verifyRange } from "@roxchain-anchor/verifier";
import type { RangeResult } from "@roxchain-anchor/verifier";

const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const FIELDS = ["from", "to", "hash", "roxRpc", "baseRpc", "contract"] as const;
type Field = (typeof FIELDS)[number];
const input = (f: Field) => el<HTMLInputElement>(f);
const value = (f: Field) => input(f).value.trim();

class InputError extends Error {}
class Cancelled extends Error {}

let running = false;
let cancel = false;

// Everything shown comes from nodes we do not trust, so it only ever goes in as text.
function show(
  tone: "good" | "bad" | "wait" | "none",
  headline: string,
  explanation: string,
  facts: [string, string][] = [],
) {
  const result = el("result");
  result.hidden = false;
  result.dataset.tone = tone;
  el("headline").textContent = headline;
  el("explanation").textContent = explanation;
  el("facts").replaceChildren(
    ...facts.flatMap(([term, text]) => {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = term;
      dd.textContent = text;
      return [dt, dd];
    }),
  );
}

function present(r: RangeResult): void {
  const one = r.from === r.to;
  const what = one ? `Block ${r.to}` : `Blocks ${r.from} to ${r.to}`;
  if (r.status === "MISMATCH") {
    show(
      "bad",
      `${what}: does not match`,
      "This RoxChain node serves data that differs from what was anchored on Base. Try another RoxChain RPC: if every node fails, the chain or its anchor is wrong.",
      [["First problem", `block ${r.mismatch!.block}: ${r.mismatch!.reason}`]],
    );
    return;
  }
  if (r.status === "NOT_YET_ANCHORED") {
    const newest =
      r.lastAnchoredBlock === undefined
        ? "No block is anchored yet."
        : `The newest anchored block is ${r.lastAnchoredBlock}.`;
    show(
      "wait",
      `${what}: not anchored yet`,
      `${newest} Try again after the next anchor.`,
    );
    return;
  }
  const facts: [string, string][] = [
    [`Hash of block ${r.to}, recomputed here`, r.blockHash!],
    [
      `Anchor ${r.anchor!.seq} on Base, for block ${r.anchor!.blockNumber}`,
      r.anchor!.blockHash,
    ],
    ["Block headers checked", String(r.headersChecked)],
  ];
  if (r.status === "WRONG_HASH") {
    show(
      "bad",
      `Block ${r.to}: not the hash you gave`,
      "The chain matches its anchor on Base, but this block has a different hash.",
      facts,
    );
  } else if (r.status === "PENDING") {
    show(
      "wait",
      `${what}: matches, not final yet`,
      "The anchor is on Base but not finalized. Check again in about 20 minutes.",
      facts,
    );
  } else {
    show(
      "good",
      `${what}: verified`,
      one
        ? "This block has not changed since it was anchored."
        : "These blocks have not changed since they were anchored.",
      facts,
    );
  }
}

function block(f: Field, name: string): bigint {
  if (!/^\d+$/.test(value(f)))
    throw new InputError(`${name} must be a whole number.`);
  return BigInt(value(f));
}

async function verify(): Promise<void> {
  const from = block("from", "From block");
  const to = value("to") ? block("to", "To block") : from;
  if (to < from)
    throw new InputError("To block must not be lower than From block.");
  const hash = value("hash");
  if (hash && !/^0x[0-9a-fA-F]{64}$/.test(hash))
    throw new InputError(
      "The block hash must be 0x followed by 64 hex characters.",
    );
  const sources = {
    roxRpc: "RoxChain RPC",
    baseRpc: "Base RPC",
    contract: "Anchor contract",
  } as const;
  for (const [f, name] of Object.entries(sources) as [Field, string][]) {
    if (!value(f)) {
      el<HTMLDetailsElement>("sources").open = true;
      throw new InputError(`${name} is missing. Set it under Data sources.`);
    }
  }
  let anchors: AnchorReader;
  let rox: JsonRpc;
  try {
    rox = new JsonRpc(value("roxRpc"));
    anchors = new AnchorReader(
      new JsonRpc(value("baseRpc")),
      value("contract"),
    );
  } catch {
    throw new InputError("An RPC URL or the contract address is not valid.");
  }

  show("none", "Checking…", "Reading the anchors from Base.");
  let last = 0;
  present(
    await verifyRange(
      {
        rox,
        anchors,
        onProgress: (n, target) => {
          if (cancel) throw new Cancelled();
          if (performance.now() - last < 100) return;
          last = performance.now();
          el("explanation").textContent = `Checked block ${n} of ${target}.`;
        },
      },
      from,
      to,
      hash || undefined,
    ),
  );
}

el<HTMLFormElement>("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (running) {
    cancel = true;
    return;
  }
  running = true;
  cancel = false;
  el("submit").textContent = "Stop";
  try {
    await verify();
  } catch (e) {
    if (e instanceof Cancelled) show("none", "Stopped", "Nothing was decided.");
    else if (e instanceof InputError) show("none", "Check the form", e.message);
    else
      show(
        "none",
        "Could not check",
        `${(e as Error).message}. This says nothing about the blocks.`,
      );
  } finally {
    running = false;
    el("submit").textContent = "Verify";
  }
});

// Defaults come from config.json; a link may prefill the blocks and hash, e.g. #from=10&to=20.
// Sources are never taken from a link: it could point at a fake contract.
const config = (await fetch("config.json")
  .then((r) => r.json())
  .catch(() => ({}))) as Partial<Record<Field, string>>;
for (const f of ["roxRpc", "baseRpc", "contract"] as const)
  input(f).value = config[f] ?? "";
const link = new URLSearchParams(location.hash.slice(1));
for (const f of ["from", "to", "hash"] as const)
  input(f).value = link.get(f) ?? "";
if (!config.contract) el<HTMLDetailsElement>("sources").open = true;
