// SPDX-License-Identifier: MIT
// A LensInput array on a real chain (PM ruling 2026-12-05): a read given an array of addresses or principal ids reads
// exactly what it reads under efs.lens.from of that array. The seed's author is anvil's account 0.
import { readFileSync } from "node:fs";
import { describe, expect, inject, it } from "vitest";
import { createEfs } from "../../src/client.ts";
import type { Address, PrincipalId, RecordId, SubjectId } from "../../src/core/hex.ts";
import { openFile } from "../../src/files/bytes.ts";
import { type FolderRef, listFolder } from "../../src/files/folders.ts";

const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  root: { principalId: PrincipalId };
  seed: {
    folder: { directoryRecordId: RecordId };
    files: { name: string; subjectId: SubjectId }[];
  };
};
const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
const docs: FolderRef = { kind: "folder", directory: deployment.seed.folder.directoryRecordId };
const author = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const strip = (x: unknown) =>
  JSON.parse(
    JSON.stringify(x, (k, v) =>
      k === "evidence" ? undefined : typeof v === "bigint" ? v.toString() : v,
    ),
  );

describe("a LensInput array (fixture)", () => {
  it("lists and opens exactly as efs.lens.from of the same array", async () => {
    expect(efs.lens.principalOf(author)).toBe(deployment.root.principalId);
    const asArray = await listFolder(efs, docs, { lens: [author] });
    const asLens = await listFolder(efs, docs, { lens: efs.lens.from([author]) });
    if (asArray.status !== "PRESENT") throw new Error(asArray.status);
    expect(asArray.rows.length).toBeGreaterThan(0);
    expect(strip(asArray)).toEqual(strip(asLens));
    // The array is read, not replaced by the default Lens (here the seed's author too): a stranger's array sees none
    // of the seed's rows.
    const stranger = await listFolder(efs, docs, {
      lens: ["0x000000000000000000000000000000000000dEaD"],
    });
    expect(stranger.status === "PRESENT" ? stranger.rows.length : 0).toBe(0);

    const file = {
      kind: "file" as const,
      subject: deployment.seed.files[0]?.subjectId as SubjectId,
    };
    const a = await openFile(efs, file, { lens: [deployment.root.principalId] });
    const b = await openFile(efs, file, { lens: efs.lens.from([deployment.root.principalId]) });
    expect(a.status).toBe("PRESENT");
    expect(strip(a)).toEqual(strip(b));
    const c = await openFile(efs, file, { lens: ["0x000000000000000000000000000000000000dEaD"] });
    expect(c.status).not.toBe("PRESENT");
  });
});
