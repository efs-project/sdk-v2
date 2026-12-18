// SPDX-License-Identifier: MIT
// A plan with a field missing or of the wrong type (a damaged journal record, or an app's invalid plan) is
// RECORD_DAMAGED before any wallet is asked, never a raw TypeError (issue 67). checkPlan used to lower-case ledger,
// realmId and principal, and read actions, bodies and effects as arrays, before checking their types. Offline: the
// endpoint is a closed port, and a counting wallet answers nothing. The live send and the journal resend are in
// test/integration/plan-damaged.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sendPlansAsBatch } from "../src/actions/batch.ts";
import { memoryJournal } from "../src/actions/index.ts";
import { checkPlan } from "../src/actions/plan.ts";
import { sendPlan } from "../src/actions/send.ts";
import type { Plan } from "../src/actions/types.ts";
import { createEfs } from "../src/client.ts";
import { EfsFault } from "../src/core/errors.ts";
import type { Hex } from "../src/core/hex.ts";
import { ACTION, PURPOSES } from "../src/generated/constants.ts";
import { SAMPLE } from "./journal-contract.ts";

const doc = JSON.parse(
  readFileSync(join(import.meta.dirname, "../fixtures/rpc/deployment.json"), "utf8"),
);
const efs = createEfs({ rpcs: ["http://127.0.0.1:9/"], deployment: doc });
const valid: Plan = { ...SAMPLE.plan, genesisBlockHash: efs.deployment.genesisBlockHash as Hex };

/** A wallet that counts every request and answers none. */
function countingWallet() {
  const w = {
    requests: [] as string[],
    provider: {
      async request({ method }: { method: string }): Promise<unknown> {
        w.requests.push(method);
        throw new Error(`no wallet here (${method})`);
      },
    },
  };
  return w;
}

const KINDS: Record<string, unknown> = {
  missing: undefined,
  number: 7,
  null: null,
  object: { toLowerCase: 1 },
};
function damage(field: string, value: unknown): Plan {
  const p = { ...valid } as Record<string, unknown>;
  if (value === undefined) delete p[field];
  else p[field] = value;
  return p as unknown as Plan;
}
const FIELDS = ["ledger", "realmId", "principal", "actions", "bodies", "effects"] as const;
const cases: [string, Plan][] = [
  ...FIELDS.flatMap((f) =>
    Object.entries(KINDS).map(([k, v]) => [`${f} ${k}`, damage(f, v)] as [string, Plan]),
  ),
  ["an effect that is null", { ...valid, effects: [null as never] }],
  [
    "a folder release whose purpose is not a string",
    {
      ...valid,
      effects: [{ code: "folders.mark", args: { act: "mark" } }],
      actions: [
        {
          ...(valid.actions[0] as Plan["actions"][number]),
          kind: ACTION.RELEASE,
          purpose: 7 as never,
        },
      ],
    },
  ],
  [
    "a folder mark effect with no args",
    {
      ...valid,
      effects: [{ code: "folders.mark" } as never],
      actions: [
        {
          ...(valid.actions[0] as Plan["actions"][number]),
          kind: ACTION.RELEASE,
          purpose: PURPOSES.childMark,
        },
      ],
    },
  ],
];

const fault = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return undefined;
};

describe("a plan with a field missing or of the wrong type (issue 67)", () => {
  it("the valid plan passes (the control)", () => {
    expect(() => checkPlan(efs, valid)).not.toThrow();
  });

  it.each(cases)("%s: checkPlan is RECORD_DAMAGED, never a raw exception", (_what, plan) => {
    const e = fault(() => checkPlan(efs, plan));
    expect(e).toBeInstanceOf(EfsFault);
    expect(e).toMatchObject({ code: "RECORD_DAMAGED" });
  });

  it.each(cases)(
    "%s: sendPlan is RECORD_DAMAGED, asks no wallet, journals nothing",
    async (_what, plan) => {
      const w = countingWallet();
      const journal = memoryJournal();
      const e = await sendPlan(
        efs,
        journal,
        { kind: "eip1193", profile: "direct", provider: w.provider, account: valid.account },
        plan,
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(EfsFault);
      expect(e).toMatchObject({ code: "RECORD_DAMAGED" });
      expect((e as EfsFault).mayHaveSent).not.toBe(true);
      expect(w.requests).toEqual([]);
      expect(await journal.get(valid.id)).toBeUndefined();
    },
  );

  it.each(cases)(
    "%s: sendPlansAsBatch is RECORD_DAMAGED and asks no wallet",
    async (_what, plan) => {
      const w = countingWallet();
      const e = await sendPlansAsBatch(efs, memoryJournal(), w.provider, [plan]).catch(
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(EfsFault);
      expect(e).toMatchObject({ code: "RECORD_DAMAGED" });
      expect((e as EfsFault).mayHaveSent).not.toBe(true);
      expect(w.requests).toEqual([]);
    },
  );
});
