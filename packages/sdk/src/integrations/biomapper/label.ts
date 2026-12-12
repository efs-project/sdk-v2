// SPDX-License-Identifier: MIT
// A poll gate's label, decided by the SDK and never by a page (PM 2026-12-08, binding rules R1 to R4; contracts-v2
// poll-artifacts.json `pins.rule`).
//
// R1. VERIFIED_HUMANS only when all of these hold, read at one block: the chain is on the list; the counter's chain,
//     address and code hash match (a counter poll); the gate's do; the code at the gate's BiomapperLog is the pinned
//     real proxy (Humanode's mock at that address is not); the node does not answer web3_clientVersion as anvil or
//     Hardhat; and the poll's scope is a real generation of that log.
// R2. The test gate is TEST (behind GatedPoll's code, if a counter poll).
// R3. Anything else is CUSTOM: counts, but no claim about who voted.
// R4. A read that fails makes the label UNKNOWN. Never a weaker label in its place.
//
// A real generation: g is a generation of the log iff g != 0 and (g == generationsHead() or
// generationsListItem(g).nextPtr != 0). Every generation but the current one has a successor, and a pointer that was
// never a generation reads as all zeros.
import { decodeFunctionResult, encodeFunctionData, keccak256 } from "viem";
import { sendAt } from "../../chain/basis.js";
import { type Basis, onEndpoint, type Step } from "../../chain/pool.js";
import type { RpcOutcome } from "../../chain/rpc.js";
import { type CallOpts, type Reason, reason } from "../../core/errors.js";
import { type Address, type Hex, lower } from "../../core/hex.js";
import type { Evidence } from "../../deployment/pin.js";
import {
  type GateKind,
  KNOWN_COUNTERS,
  KNOWN_GATES,
  type KnownCounter,
  type KnownGate,
} from "./chains.js";
import { biomapperLogAbi } from "./check.js";
import type { CountSide } from "./count.js";
import { generationOfScope } from "./poll.js";

/** What a poll's gate is, as far as this SDK can vouch (see the rules above). */
export type GateLabel =
  | {
      label: "VERIFIED_HUMANS";
      kind: GateKind;
      name: string;
      /** The poll's generation (its scope), a real generation of the pinned log. */
      generation: bigint;
      /** Is it the log's current generation. An ended one still counts the people biomapped in it. */
      currentGeneration: boolean;
    }
  | { label: "TEST"; kind: GateKind; name: string }
  /** No claim about who may vote. `kind`, when the code is one this SDK recognises, says how to ask it. */
  | { label: "CUSTOM"; kind?: GateKind }
  /** A read the label needs failed: no label at all (R4). */
  | { label: "UNKNOWN"; reason: Reason };

/** @internal What the label is decided from: everything read at one block. */
export interface LabelFacts {
  chainId: number;
  scope: Hex;
  gate: { address: Address; codehash: Hex | null };
  /** A counter poll's counter. Absent: a tags poll. */
  counter?: { address: Address; codehash: Hex | null } | undefined;
  /** The log a listed Biomapper gate asks. Absent when the gate is not one, or is the log itself. */
  log?: { address: Address; codehash: Hex | null } | undefined;
  /** web3_clientVersion. */
  client: string;
  /** The log's generationsHead and generationsListItem(scope).nextPtr. Absent: not read (no listed log). */
  generation?: { head: bigint; nextPtr: bigint } | undefined;
}

/** @internal Lists to match against (the shipped ones by default). */
export interface KnownLists {
  gates?: readonly KnownGate[];
  counters?: readonly KnownCounter[];
}

const LOCAL_NODE = /anvil|hardhat/i;

/** @internal The listed VERIFIED_HUMANS gate at this chain and address, whatever code is there. */
function listedAt(
  chainId: number,
  address: Address,
  gates: readonly KnownGate[],
): KnownGate | undefined {
  const a = lower(address);
  return gates.find(
    (g) => g.label === "VERIFIED_HUMANS" && g.chainId === chainId && g.address === a,
  );
}

/**
 * @internal Does this entry match code `h` at address `a` on `chainId`: its code hash, and its chain and address
 * where it names them (a TEST or CUSTOM entry with neither matches its code anywhere).
 */
function matches(g: KnownGate, chainId: number, a: Address, h: string): boolean {
  return (
    g.codehash === h &&
    (g.chainId === null || g.chainId === chainId) &&
    (g.address === null || g.address === a)
  );
}

/**
 * @internal The entry of the list the code at `address` on `chainId` is, matched as decideLabel matches it: the
 * listed VERIFIED_HUMANS entry at that chain and address when the code is its own, else a TEST entry, else any entry
 * the code matches. Undefined for no code, or code this SDK does not recognise. It says how to ask the gate (and,
 * for a Biomapper gate, which log), never a label: the label needs every fact of R1.
 */
export function knownGateOf(
  chainId: number,
  address: Address,
  codehash: Hex | null,
  gates: readonly KnownGate[] = KNOWN_GATES,
): KnownGate | undefined {
  const h = codehash?.toLowerCase();
  if (!h) return undefined;
  const a = lower(address);
  const listed = listedAt(chainId, a, gates);
  if (listed && listed.codehash === h) return listed;
  return (
    gates.find((g) => g.label === "TEST" && matches(g, chainId, a, h)) ??
    gates.find((g) => matches(g, chainId, a, h))
  );
}

/** @internal The label from facts read at one block: R1 to R3 (R4 is the reader's). */
export function decideLabel(f: LabelFacts, k: KnownLists = {}): GateLabel {
  const gates = k.gates ?? KNOWN_GATES;
  const counters = k.counters ?? KNOWN_COUNTERS;
  const h = f.gate.codehash?.toLowerCase();
  if (!h) return { label: "CUSTOM" };
  const a = lower(f.gate.address);
  const ch = f.counter?.codehash?.toLowerCase();
  const counterCode = !f.counter || (!!ch && counters.some((c) => c.codehash === ch));
  const listed = listedAt(f.chainId, a, gates);
  if (listed && listed.codehash === h) {
    const counterPinned =
      !f.counter ||
      counters.some(
        (c) =>
          c.chainId === f.chainId &&
          c.address === lower(f.counter?.address ?? "0x") &&
          c.codehash === ch,
      );
    const logPinned = listed.log
      ? f.log !== undefined &&
        lower(f.log.address) === listed.log.address &&
        f.log.codehash?.toLowerCase() === listed.log.codehash
      : true; // the gate is the log itself: its own code hash was the pinned proxy's
    const g = generationOfScope(f.scope);
    const real =
      f.generation !== undefined &&
      g !== 0n &&
      (g === f.generation.head || f.generation.nextPtr !== 0n);
    if (counterPinned && logPinned && !LOCAL_NODE.test(f.client) && real)
      return {
        label: "VERIFIED_HUMANS",
        kind: listed.kind,
        name: listed.name,
        generation: g,
        currentGeneration: g === f.generation?.head,
      };
    return { label: "CUSTOM", kind: listed.kind };
  }
  const match = (g: KnownGate) => matches(g, f.chainId, a, h);
  const test = gates.find((g) => g.label === "TEST" && match(g));
  if (test && counterCode) return { label: "TEST", kind: test.kind, name: test.name };
  const recognised = gates.find(match);
  return recognised ? { label: "CUSTOM", kind: recognised.kind } : { label: "CUSTOM" };
}

/** @internal What readLabel saw: the label, and the codes it read (absent when a read failed). */
export interface LabelRead {
  label: GateLabel;
  gate: { address: Address; codehash?: Hex | null };
  counter?: { address: Address; codehash?: Hex | null };
  evidence: Evidence;
}

type Read = {
  gate: Hex | null;
  counter: Hex | null | undefined;
  log: Hex | null | undefined;
  client: string;
  generation: { head: bigint; nextPtr: bigint } | undefined;
};

const failed = (out: RpcOutcome | undefined): Step<never> => ({
  ok: false,
  retryElsewhere: true,
  reason: out && !out.ok ? out.reason : reason("RPC_UNAVAILABLE", "transient"),
});
/** @internal An eth_getCode reply as a code hash: null for no code there, or the step that moves the read on. */
export function codeHash(out: RpcOutcome | undefined): Step<Hex | null> {
  if (!out?.ok) return failed(out);
  if (typeof out.result !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(out.result))
    return {
      ok: false,
      retryElsewhere: true,
      reason: reason("RPC_ERROR", "transient", "eth_getCode did not decode"),
    };
  return { ok: true, value: out.result === "0x" ? null : keccak256(out.result as Hex) };
}

/**
 * @internal Every fact the label needs, in one batch at the basis, then decideLabel. Read on the chain the poll is
 * counted on (`side`: the client's own, or a count reader's), at a basis of that chain, so R1 to R4 hold there: its
 * node, its codes, its generations. A read that fails on every endpoint is UNKNOWN with its reason (R4).
 */
export async function readLabel(
  side: CountSide,
  target: { gate: Address; scope: Hex; counter?: Address | undefined },
  basis: Basis,
  o: CallOpts & { known?: KnownLists } = {},
): Promise<LabelRead> {
  const gates = o.known?.gates ?? KNOWN_GATES;
  const chainId = side.chainId;
  const gate = lower(target.gate);
  const counter = target.counter === undefined ? undefined : lower(target.counter);
  const listed = listedAt(chainId, gate, gates);
  // the log whose generations the scope must be one of: the listed gate's, or the listed log itself
  const askLog = listed ? (listed.log?.address ?? gate) : undefined;
  const logToHash = listed?.log?.address;
  const g = generationOfScope(target.scope);
  let requests = 0;
  const r = await onEndpoint(
    side.pool,
    async (s): Promise<Step<Read>> => {
      requests++;
      const at = { blockHash: basis.blockHash, requireCanonical: true };
      const call = (data: Hex) => ({ method: "eth_call", params: [{ to: askLog, data }, at] });
      const reqs = [
        { method: "eth_getCode", params: [gate, at] },
        { method: "web3_clientVersion", params: [] },
        ...(counter ? [{ method: "eth_getCode", params: [counter, at] }] : []),
        ...(logToHash ? [{ method: "eth_getCode", params: [logToHash, at] }] : []),
        ...(askLog
          ? [
              call(encodeFunctionData({ abi: biomapperLogAbi, functionName: "generationsHead" })),
              call(
                encodeFunctionData({
                  abi: biomapperLogAbi,
                  functionName: "generationsListItem",
                  args: [g],
                }),
              ),
            ]
          : []),
      ];
      // Guarded (chain/basis.ts sendAt): Frontier answers eth_getCode "0x" at a block it does not hold, which would
      // read as "no code there".
      const outs = await sendAt(s, basis, reqs);
      let i = 0;
      const gh = codeHash(outs[i++]);
      if (!gh.ok) return gh;
      const cv = outs[i++];
      if (!cv?.ok) return failed(cv);
      if (typeof cv.result !== "string")
        return {
          ok: false,
          retryElsewhere: true,
          reason: reason("RPC_ERROR", "transient", "web3_clientVersion"),
        };
      let ch: Hex | null | undefined;
      if (counter) {
        const c = codeHash(outs[i++]);
        if (!c.ok) return c;
        ch = c.value;
      }
      let lh: Hex | null | undefined;
      if (logToHash) {
        const l = codeHash(outs[i++]);
        if (!l.ok) return l;
        lh = l.value;
      }
      let generation: Read["generation"];
      if (askLog) {
        const head = outs[i++];
        const item = outs[i++];
        if (!head?.ok) return failed(head);
        if (!item?.ok) return failed(item);
        // no code at the log: nothing there has generations (the label falls on the code check, not on a failure)
        if (head.result !== "0x" || item.result !== "0x")
          try {
            const h = decodeFunctionResult({
              abi: biomapperLogAbi,
              functionName: "generationsHead",
              data: head.result as Hex,
            }) as bigint;
            const it = decodeFunctionResult({
              abi: biomapperLogAbi,
              functionName: "generationsListItem",
              data: item.result as Hex,
            }) as { nextPtr: bigint };
            generation = { head: h, nextPtr: it.nextPtr };
          } catch {
            return {
              ok: false,
              retryElsewhere: true,
              reason: reason("RPC_ERROR", "transient", "the log's generations did not decode"),
            };
          }
      }
      return {
        ok: true,
        value: { gate: gh.value, counter: ch, log: lh, client: cv.result, generation },
      };
    },
    o,
  );
  const evidence: Evidence = { attempts: r.attempts, requests };
  if (!r.ok)
    return {
      label: { label: "UNKNOWN", reason: r.reason },
      gate: { address: gate },
      ...(counter ? { counter: { address: counter } } : {}),
      evidence,
    };
  const v = r.value;
  const label = decideLabel(
    {
      chainId,
      scope: target.scope,
      gate: { address: gate, codehash: v.gate },
      counter: counter ? { address: counter, codehash: v.counter ?? null } : undefined,
      log: logToHash ? { address: logToHash, codehash: v.log ?? null } : undefined,
      client: v.client,
      generation: v.generation,
    },
    o.known ?? {},
  );
  return {
    label,
    gate: { address: gate, codehash: v.gate },
    ...(counter ? { counter: { address: counter, codehash: v.counter ?? null } } : {}),
    evidence,
  };
}
