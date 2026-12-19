// SPDX-License-Identifier: MIT
// localLocks (memoryJournal, fileJournal within one process, indexedDbJournal without Web Locks): a waiter whose timed
// wait runs out leaves the lock exactly as held as it found it (issue 85). On a2b21ab the last such waiter deleted the
// lock's entry, so the next caller ran while the holder still held the lock.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Journal, localLocks, memoryJournal } from "../src/actions/journal.ts";
import { fileJournal } from "../src/node/journal.ts";

/** A holder of `lock` that keeps it until `release()`; `inside` counts holders at once, `most` the most seen. */
function harness() {
  const withLock = localLocks();
  const s = { inside: 0, most: 0, order: [] as string[] };
  const body = (who: string, hold?: Promise<void>) => async () => {
    s.inside++;
    s.most = Math.max(s.most, s.inside);
    s.order.push(who);
    if (hold) await hold;
    s.inside--;
    return who;
  };
  const holder = (lock = "L") => {
    let release = (): void => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const done = withLock(lock, true, body("H", hold));
    return { done, release };
  };
  return { withLock, s, body, holder };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("localLocks: a waiter that gives up keeps the lock held (issue 85)", () => {
  it("the last waiter gives up: a wait-false caller after it is BUSY while the holder holds", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    expect(await withLock("L", 20, body("W"))).toBe("BUSY");
    expect(await withLock("L", false, body("N"))).toBe("BUSY");
    expect(s.most).toBe(1);
    h.release();
    expect(await h.done).toBe("H");
    expect(s.order).toEqual(["H"]);
  });

  it("the last waiter gives up: a wait-true caller after it runs only once the holder releases", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    expect(await withLock("L", 20, body("W"))).toBe("BUSY");
    const n = withLock("L", true, body("N"));
    await tick();
    expect(s.order).toEqual(["H"]); // N still waits
    h.release();
    expect(await n).toBe("N");
    expect(s.order).toEqual(["H", "N"]);
    expect(s.most).toBe(1);
  });

  it("two waiters, the first gives up: the second still runs only after the holder", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    const w1 = withLock("L", 20, body("W1"));
    const w2 = withLock("L", true, body("W2"));
    expect(await w1).toBe("BUSY");
    await tick();
    expect(s.order).toEqual(["H"]);
    expect(await withLock("L", false, body("N"))).toBe("BUSY");
    h.release();
    expect(await w2).toBe("W2");
    expect(s.order).toEqual(["H", "W2"]);
    expect(s.most).toBe(1);
  });

  it("two waiters that both give up, then a timed caller: still BUSY while the holder holds", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    const w1 = withLock("L", 20, body("W1"));
    const w2 = withLock("L", 30, body("W2"));
    expect([await w1, await w2]).toEqual(["BUSY", "BUSY"]);
    expect(await withLock("L", 20, body("N"))).toBe("BUSY");
    expect(s.most).toBe(1);
    h.release();
    await h.done;
  });

  it("no stale entry: after the holder releases, with every waiter gone, a wait-false caller gets the lock", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    expect(await withLock("L", 20, body("W"))).toBe("BUSY");
    h.release();
    await h.done;
    await tick();
    expect(await withLock("L", false, body("N"))).toBe("N");
    expect(await withLock("L", false, body("N2"))).toBe("N2");
    expect(s.order).toEqual(["H", "N", "N2"]);
  });

  it("order kept: later waiters never overtake earlier live ones, around a waiter that gave up", async () => {
    const { withLock, s, body, holder } = harness();
    const h = holder();
    await tick();
    const a = withLock("L", true, body("A"));
    const gone = withLock("L", 20, body("G"));
    const b = withLock("L", 10_000, body("B"));
    const c = withLock("L", true, body("C"));
    expect(await gone).toBe("BUSY");
    const d = withLock("L", true, body("D"));
    h.release();
    expect(await Promise.all([a, b, c, d])).toEqual(["A", "B", "C", "D"]);
    expect(s.order).toEqual(["H", "A", "B", "C", "D"]);
    expect(s.most).toBe(1);
  });

  it("other locks are untouched by a waiter giving up", async () => {
    const { withLock, body, holder } = harness();
    const h = holder("L");
    await tick();
    expect(await withLock("L", 20, body("W"))).toBe("BUSY");
    expect(await withLock("M", false, body("M1"))).toBe("M1");
    h.release();
    await h.done;
  });
});

describe("the journals built on localLocks keep the lock after a waiter gives up (issue 85)", () => {
  const dir = mkdtempSync(join(tmpdir(), "efs-local-locks-"));
  const cases: [string, () => Journal][] = [
    ["memoryJournal", () => memoryJournal()],
    ["fileJournal (one process)", () => fileJournal(join(dir, String(Math.random())))],
  ];
  for (const [name, make] of cases)
    it(`${name}: holder, a timed waiter gives up, then a wait-false caller is BUSY`, async () => {
      const j = make();
      let release = (): void => {};
      const hold = new Promise<void>((r) => {
        release = r;
      });
      let inside = 0;
      const h = j.withLock("efs:test", true, async () => {
        inside++;
        await hold;
        inside--;
      });
      await tick();
      expect(await j.withLock("efs:test", 20, async () => "W")).toBe("BUSY");
      expect(await j.withLock("efs:test", false, async () => (inside ? "TWO HOLDERS" : "N"))).toBe(
        "BUSY",
      );
      release();
      await h;
      expect(await j.withLock("efs:test", false, async () => "N")).toBe("N");
    });
  it("cleans up", () => rmSync(dir, { recursive: true, force: true }));
});
