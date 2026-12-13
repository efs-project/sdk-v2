// SPDX-License-Identifier: MIT
// A backlink is historical. Only its author's current head can name the target, and ownership for
// the first-choice rule is independent of the name eventually chosen.
import type { Basis, Session, Step } from "../chain/pool.js";
import type { RpcOutcome } from "../chain/rpc.js";
import {
  bytesToHex,
  type Hex,
  lower,
  type PrincipalId,
  type RecordId,
  ZERO_WORD,
} from "../core/hex.js";
import { ledgerViewsAbi } from "../generated/abis.js";
import { FILES } from "../generated/constants.js";
import { chainStatus, headState } from "../protocol/status.js";
import { callsIn, placeRecords, topicPathAt } from "../tags/path-records.js";
import { badReply, decoded } from "../tags/plan.js";
import { topicTypesOf } from "../tags/topics.js";
import type { Ctx } from "./bytes.js";
import {
  decodePrincipal,
  fixedParent,
  type ParentRef,
  principalProbe,
  selectionAgrees,
} from "./folders.js";

export type FolderHead = {
  state: number;
  revision: bigint;
  admission: bigint;
  targetKind: number;
  prevAdmission: bigint;
  bindingOrdinal: bigint;
  notAfter: number;
  target: Hex;
  strength: number;
};

// The scope and backlink lists both imply a stated binding. LedgerRows.head clears the target
// unless BOUND, not the kind: zero kind on a mask or release means it was never bound.
export function statedFolderHead(h: FolderHead, bindingOrdinal: bigint): boolean {
  if (
    bindingOrdinal === 0n ||
    h.bindingOrdinal !== bindingOrdinal ||
    h.revision === 0n ||
    h.prevAdmission >= h.admission ||
    (h.revision === 1n) !== (h.prevAdmission === 0n) ||
    h.notAfter !== 0
  )
    return false;
  const boundKind =
    h.targetKind === FILES.targetKind.RECORD || h.targetKind === FILES.targetKind.SUBJECT;
  const state = headState(h.state);
  if (state === "BOUND") return boundKind && h.target !== ZERO_WORD;
  if (h.target !== ZERO_WORD || (!boundKind && h.targetKind !== 0)) return false;
  if (state === "MASKED") return h.revision > 1n || h.targetKind === 0;
  return state === "RELEASED" && h.revision > 1n && h.strength === 0;
}

const emptyHead: FolderHead = {
  state: 0,
  revision: 0n,
  admission: 0n,
  targetKind: 0,
  prevAdmission: 0n,
  bindingOrdinal: 0n,
  notAfter: 0,
  target: ZERO_WORD,
  strength: 0,
};

const sameHead = (a: FolderHead, b: FolderHead) =>
  a.state === b.state &&
  a.revision === b.revision &&
  a.admission === b.admission &&
  a.targetKind === b.targetKind &&
  a.prevAdmission === b.prevAdmission &&
  a.bindingOrdinal === b.bindingOrdinal &&
  a.notAfter === b.notAfter &&
  a.target === b.target &&
  a.strength === b.strength;

export function currentBacklink(
  out: RpcOutcome | undefined,
  target: Hex,
  bindingOrdinal: bigint,
  admission: bigint,
): Step<boolean> {
  const h = decoded<[number, FolderHead, number, readonly FolderHead[]]>(
    ledgerViewsAbi,
    "headsAt",
    out,
  );
  if (!h.ok) return h;
  const [status, selected, index, all] = h.value;
  const mine = all[0];
  if (!mine || all.length !== 1 || !statedFolderHead(mine, bindingOrdinal) || mine.targetKind === 0)
    return badReply("headsAt (one consistent head)");
  const state = headState(mine.state);
  // The posting is a BIND admission, not a binding ordinal. A later head can supersede it.
  const current = state === "BOUND" && lower(mine.target) === target;
  if (
    admission === 0n ||
    mine.admission < admission ||
    (mine.admission === admission ? !current : mine.prevAdmission < admission)
  )
    return badReply("headsAt (head contradicts its backlink admission)");
  if (
    !selectionAgrees(chainStatus(status), index, [state]) ||
    (state === "RELEASED"
      ? index !== 255 || !sameHead(selected, emptyHead)
      : !sameHead(selected, mine))
  )
    return badReply("headsAt (the author's selection)");
  return { ok: true, value: current };
}

// Probe only potential reader/tagger placements. Root and topics never have owners, and an
// address-shaped home does not tell us whether its owner is a key or a contract principal.
export async function backlinkParents(
  s: Session,
  basis: Basis,
  ctx: Ctx,
  candidates: Hex[],
): Promise<
  Step<{
    owners: Map<Hex, PrincipalId>;
    resolve(ids: Hex[]): Promise<Step<Map<Hex, ParentRef>>>;
  }>
> {
  const { efs } = ctx;
  const load = placeRecords(s, basis, ctx);
  const owners = new Map<Hex, PrincipalId>();
  const parents = new Map<Hex, ParentRef>();
  const directory = lower(efs.deployment.typeIds["files-directory/1"] as Hex);
  const unique = [...new Set(candidates)];
  const homes = unique.flatMap((id) => {
    const ref = fixedParent(id);
    return ref?.kind === "home" ? [{ id, address: ref.address }] : [];
  });
  ctx.requests += homes.length;
  const probes = await callsIn(
    s,
    basis,
    homes.map(({ address }) => principalProbe(address)),
  );
  for (const [i, home] of homes.entries()) {
    const owner = decodePrincipal(efs, home.address, probes[i]);
    if (!owner.ok) return owner;
    owners.set(home.id, owner.value);
  }

  const check = async (ids: Hex[], chosen: boolean): Promise<Step<Map<Hex, ParentRef>>> => {
    const records: Hex[] = [];
    for (const id of new Set(ids)) {
      if (parents.has(id)) continue;
      const fixed = fixedParent(id);
      if (fixed) parents.set(id, fixed);
      else records.push(id);
    }
    const batch = await load(records);
    if (!batch.ok) return batch;
    for (const record of batch.value) {
      const { id, body, typeId } = record;
      if (!body) return badReply("a missing backlink parent");
      if (typeId === directory) {
        if (body.length !== 64) return badReply("a Directory parent");
        owners.set(id, lower(bytesToHex(body.subarray(0, 32))) as PrincipalId);
        parents.set(id, { kind: "folder", directory: id as RecordId });
        continue;
      }
      const t = topicTypesOf(efs.deployment);
      if (typeId !== t.word && typeId !== t.path) return badReply("a non-folder backlink parent");
      if (!chosen) continue;
      const path = await topicPathAt(load, t, record);
      if (!path.ok) return path;
      parents.set(id, { kind: "path", words: path.value.words });
    }
    return { ok: true, value: parents };
  };
  const checked = await check(unique, false);
  if (!checked.ok) return checked;
  return { ok: true, value: { owners, resolve: (ids) => check(ids, true) } };
}
