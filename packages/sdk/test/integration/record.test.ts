// SPDX-License-Identifier: MIT
// Record real results from a fixture chain into fixtures/*.json, for the client's chain-free UI tests.
// Runs only with EFS_RECORD=1 (pnpm record:fixtures). Each file: { schema, contractsCommit, case, note, result }.
// `result` is encoded with toJson (bigint and Uint8Array tagged); decode it with fromJson.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, sha256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, inject, it } from "vitest";
import { createWriter, type Journal, memoryJournal } from "../../src/actions/index.ts";
import type { Eip1193Like, FetchLike } from "../../src/chain/rpc.ts";
import { createEfs } from "../../src/client.ts";
import type { Hex, RecordId, SubjectId } from "../../src/core/hex.ts";
import { toJson } from "../../src/core/json.ts";
import { type OpenedFile, openFile, readBytes, readRange } from "../../src/files/bytes.ts";
import { planEditFile } from "../../src/files/edit.ts";
import { listFolder, openObject } from "../../src/files/folders.ts";
import { PROTOCOL_INPUTS } from "../../src/generated/inputs.ts";
import { type RpcTranscript, recordingFetch, recordingProvider } from "../../src/testing/index.ts";
import { putExternal, putInline } from "./recipes.ts";

const RECORD = process.env["EFS_RECORD"] === "1";
const OUT = join(import.meta.dirname, "../../fixtures");
const fixture = inject("fixture") as { rpcUrl: string; deployment: string };
const deployment = JSON.parse(readFileSync(fixture.deployment, "utf8")) as {
  seed: { root: { directoryRecordId: Hex }; files: { name: string; subjectId: string }[] };
};
const subject = (n: string) =>
  deployment.seed.files.find((f) => f.name === n)?.subjectId as SubjectId;

function save(name: string, note: string, result: unknown): void {
  mkdirSync(OUT, { recursive: true });
  const doc = {
    schema: "efs-sdk-fixture/1",
    contractsCommit: PROTOCOL_INPUTS.contractsCommit,
    case: name,
    note,
    result,
  };
  writeFileSync(join(OUT, `${name}.json`), `${toJson(doc, 2)}\n`);
}

/**
 * A fake gateway: serves `body` for every URL but the fixture chain's, or a status code. The chain stays real: a read
 * whose location fails also reads the digest list there (other locations of the same bytes).
 */
const gateway =
  (body: Uint8Array | number): FetchLike =>
  async (url, init) =>
    url.startsWith(fixture.rpcUrl)
      ? (globalThis.fetch as unknown as FetchLike)(url, init)
      : typeof body === "number"
        ? {
            ok: false,
            status: body,
            headers: { get: () => null },
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        : {
            ok: true,
            status: 200,
            headers: { get: () => String(body.length) },
            text: async () => "",
            arrayBuffer: async () => body.slice().buffer,
          };

describe.runIf(RECORD)("record fixtures", () => {
  it("records pin, open, bytes and journal results", async () => {
    const efs = createEfs({ rpcs: [{ url: fixture.rpcUrl, label: "local fixture" }], deployment });
    save("pin-verified", "efs.pin() against the true deployment document", await efs.pin());
    const forged = structuredClone(deployment) as unknown as {
      readers: { lensReader: { runtimeCodehash: string } };
    };
    forged.readers.lensReader.runtimeCodehash = `0x${"ab".repeat(32)}`;
    save(
      "pin-mismatch",
      "efs.pin() with a forged LensReader code hash in the document",
      await createEfs({ rpcs: [fixture.rpcUrl], deployment: forged }).pin(),
    );
    save(
      "pin-unknown",
      "efs.pin() with every endpoint down",
      await createEfs({
        rpcs: [{ url: "http://127.0.0.1:1", label: "offline node" }],
        deployment,
        timeoutMs: 1000,
      }).pin(),
    );

    const inline = await openFile(efs, { kind: "file", subject: subject("readme.txt") });
    save("open-inline", "openFile on an inline file (readme.txt)", inline);
    if (inline.status === "PRESENT")
      save(
        "bytes-inline-verified",
        "readBytes on the inline file",
        await readBytes(efs, inline.file),
      );
    const span = await openFile(efs, { kind: "file", subject: subject("big.bin") });
    save("open-span", "openFile on a 20,000-byte span-tree file (big.bin)", span);
    if (span.status === "PRESENT")
      save(
        "bytes-span-range-verified",
        "readRange 8150..8170 across a chunk boundary",
        await readRange(efs, span.file, { offset: 8150n, length: 20n }),
      );
    const ext = await openFile(efs, { kind: "file", subject: subject("remote.txt") });
    save(
      "open-external",
      "openFile on a files-external/1 file with a web3:// locator (remote.txt)",
      ext,
    );
    if (ext.status === "PRESENT") {
      // The seed's remote.txt names a revision its gateway serves (efs-fixture-seed/6, contracts e51cfe9), so the
      // no-contract case is made here: the same file at a zero-address locator, own location only, read before
      // remote.txt's bytes are verified anywhere (a verified read caches them by their hash).
      save(
        "bytes-web3-no-contract",
        "readBytes on the seed's web3:// file at a locator naming the zero address, no other locations: UNAVAILABLE (no contract)",
        await readBytes(
          efs,
          {
            ...ext.file,
            locations: [
              {
                scheme: "web3",
                uri: `web3://0x${"0".repeat(40)}:${efs.deployment.chainId}/remote.txt`,
              },
            ],
          },
          { otherLocations: false },
        ),
      );
      const seedUrl = (
        deployment as unknown as { readers: { web3Gateway: { seedUrl: string } } }
      ).readers.web3Gateway.seedUrl.replace(/readme\.txt$/, "");
      const big = deployment.seed.files.find((f) => f.name === "big.bin") as unknown as {
        length: number;
        sha256: Hex;
      };
      save(
        "bytes-web3-verified",
        "readBytes on a web3:// location served by the fixture's EfsWeb3Gateway (3 chunks): VERIFIED",
        await readBytes(efs, {
          ...ext.file,
          size: BigInt(big.length),
          sha256: big.sha256,
          locations: [{ scheme: "web3", uri: `${seedUrl}big.bin` }],
        }),
      );
      save(
        "bytes-external-unsupported",
        "readBytes on a web3:// location on another chain (the client has RPC endpoints for its own chain only), no other locations",
        // other locations off: since seed /6 the same bytes have a readable location, which would be found and read
        await readBytes(
          efs,
          {
            ...ext.file,
            locations: [{ scheme: "web3", uri: `${seedUrl.replace(/:\d+\//, ":1/")}remote.txt` }],
          },
          { otherLocations: false },
        ),
      );
      // last: a verified read caches remote.txt's bytes by their hash, and the reads above must not find them
      save(
        "bytes-web3-own-locator",
        "readBytes on the seed's web3:// file at its own locator (web3://<gateway>:<chainId>/~efs/v/<revision>): VERIFIED",
        await readBytes(efs, ext.file),
      );
    }

    // External https locations through injected gateways (synthetic locations; the real verification path).
    const text = new TextEncoder().encode("hello from a gateway\n");
    const file: OpenedFile = {
      file: subject("remote.txt"),
      revision: `0x${"11".repeat(32)}` as RecordId,
      author: null,
      revisionPublisher: `0x${"0".repeat(64)}` as never,
      size: BigInt(text.length),
      sha256: sha256(text),
      layout: "external",
      locations: [{ scheme: "https", uri: "https://files.example/hello.txt" }],
    };
    // Publisher https:// is off by default (privacy): these record what an app with https allowed sees.
    const via = (fetch: FetchLike) =>
      createEfs({
        rpcs: [fixture.rpcUrl],
        deployment,
        fetch,
        gateways: { allowSchemes: ["https", "ipfs", "ar", "data"] },
      });
    save(
      "bytes-external-blocked",
      "readBytes on an https location with the default policy: POLICY_BLOCKED, naming the origin (offer allowOrigins)",
      await readBytes(
        createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: gateway(text) }),
        file,
      ),
    );
    save(
      "bytes-external-allowed-once",
      "readBytes with { allowOrigins: ['https://files.example'] } under the default policy: VERIFIED",
      await readBytes(
        createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: gateway(text) }),
        file,
        {
          allowOrigins: ["https://files.example"],
        },
      ),
    );
    save(
      "bytes-external-verified",
      "readBytes on an https location serving the right bytes (https allowed)",
      await readBytes(via(gateway(text)), file),
    );
    save(
      "bytes-external-mismatch",
      "readBytes on an https location serving tampered bytes (never handed back)",
      await readBytes(via(gateway(new TextEncoder().encode("tampered"))), file),
    );
    save(
      "bytes-external-unavailable",
      "readBytes on an https location answering 404",
      await readBytes(via(gateway(404)), file),
    );
    save(
      "bytes-policy-blocked",
      "readBytes on a plain http:// location (blocked even with https allowed)",
      await readBytes(via(gateway(text)), {
        ...file,
        locations: [{ scheme: "http", uri: "http://files.example/hello.txt" }],
      }),
    );

    save(
      "open-absent",
      "openFile on a file subject nobody created",
      await openFile(efs, { kind: "file", subject: keccak256(toHex("no such file")) as SubjectId }),
    );
    save(
      "open-unknown",
      "openFile with every endpoint down",
      await openFile(
        createEfs({
          rpcs: [{ url: "http://127.0.0.1:1", label: "offline node" }],
          deployment,
          timeoutMs: 1000,
        }),
        { kind: "file", subject: subject("readme.txt") },
      ),
    );

    // Journal: an ambiguous submission before and after reconcile.
    const journal = memoryJournal();
    const rpc = async (method: string, params: unknown[] = []) => {
      const r = await fetch(fixture.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return ((await r.json()) as { result: unknown }).result;
    };
    const bob = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Hex;
    const lossy = {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === "eth_accounts") return [bob];
        if (method === "eth_sendTransaction") {
          await rpc(method, params as unknown[]);
          throw new Error("network connection lost");
        }
        return rpc(method, (params as unknown[]) ?? []);
      },
    };
    const w = await createWriter(efs, {
      authorizer: { kind: "eip1193", profile: "direct", provider: lossy },
      journal,
    });
    const planned = await w.planActions(
      putInline(
        efs,
        w.principal,
        deployment.seed.root.directoryRecordId,
        "fixture-lost.txt",
        text,
        keccak256(toHex("fixture-lost")),
      ),
    );
    if (planned.status !== "PLANNED") throw new Error(planned.status);
    const sent = await w.send(planned.plan);
    save("send-ambiguous", "writer.send() whose wallet response was lost", sent);
    save(
      "journal-ambiguous-before",
      "the attempt record right after the lost response",
      await journal.get(planned.plan.id),
    );
    await rpc("evm_mine");
    const rec = await w.reconcile(planned.plan.id);
    save("reconcile-committed", "writer.reconcile() after the lost response", rec);
    save(
      "journal-ambiguous-after",
      "the attempt record after reconcile",
      await journal.get(planned.plan.id),
    );
    expect(rec.outcome).toBe("COMMITTED");
  });
});

/**
 * RPC transcripts: the JSON-RPC traffic of the real SDK on this chain, for chain-free e2e replays
 * (`@efs/sdk/testing`). Each case starts from a fresh client, so the endpoint chain check is included.
 */
describe.runIf(RECORD)("record RPC transcripts", () => {
  const RPC_OUT = join(OUT, "rpc");
  const record = async (
    name: string,
    note: string,
    ids: Record<string, string>,
    run: (efs: ReturnType<typeof createEfs>, steps: string[]) => Promise<void>,
    inner: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) => {
    const rec = recordingFetch(inner);
    const efs = createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: rec.fetch });
    const steps: string[] = [];
    await run(efs, steps);
    const t: RpcTranscript = {
      schema: "efs-sdk-rpc-transcript/1",
      case: name,
      note,
      contractsCommit: PROTOCOL_INPUTS.contractsCommit,
      ids,
      steps,
      calls: rec.calls,
    };
    mkdirSync(RPC_OUT, { recursive: true });
    writeFileSync(join(RPC_OUT, `${name}.json`), `${JSON.stringify(t, null, 2)}\n`);
  };

  it("records the deployment document and the read transcripts", async () => {
    mkdirSync(RPC_OUT, { recursive: true });
    writeFileSync(join(RPC_OUT, "deployment.json"), readFileSync(fixture.deployment, "utf8"));
    const inline = subject("readme.txt");
    const span = subject("big.bin");
    const absent = keccak256(toHex("no such file")) as SubjectId;

    await record(
      "pin-verified",
      "createEfs({ deployment }).pin() → VERIFIED",
      {},
      async (efs, steps) => {
        steps.push("efs.pin()");
        expect((await efs.pin()).status).toBe("VERIFIED");
      },
    );
    // Object links, routed as a client does: openObject first (the id fixes the kind), then the file's own open
    // (`opened.open`, reused for its bytes) or the folder's listing.
    const fileOf = async (efs: ReturnType<typeof createEfs>, id: Hex): Promise<OpenedFile> => {
      const o = await openObject(efs, id);
      if (o.status !== "FILE") throw new Error(o.status);
      if (o.open.status !== "PRESENT") throw new Error(o.open.status);
      return o.open.file;
    };
    await record(
      "open-inline",
      "openObject(readme.txt) → FILE, its open PRESENT inline, then readBytes → VERIFIED → openObject again " +
        "(warm record cache)",
      { file: inline },
      async (efs, steps) => {
        steps.push(
          "openObject(efs, ids.file)  // FILE; opened = result.open",
          "readBytes(efs, opened.file)",
          "openObject(efs, ids.file)  // FILE again: the revision from the record cache, its header read for revisionPublisher",
        );
        const f = await fileOf(efs, inline);
        expect((await readBytes(efs, f)).grade).toBe("VERIFIED");
        expect((await fileOf(efs, inline)).revisionPublisher).toBe(f.revisionPublisher); // warm
      },
    );
    await record(
      "open-absent",
      "openObject on an id nobody created or published → ABSENT_PROVEN",
      { file: absent },
      async (efs, steps) => {
        steps.push("openObject(efs, ids.file)  // ABSENT_PROVEN");
        expect((await openObject(efs, absent)).status).toBe("ABSENT_PROVEN");
      },
    );
    const folderId = (deployment as unknown as { seed: { root: { directoryRecordId: Hex } } }).seed
      .root.directoryRecordId;
    await record(
      "open-folder",
      "openObject(docs/) → FOLDER with its owner, then listFolder on it (default Lens, no options) → PRESENT",
      { folder: folderId },
      async (efs, steps) => {
        steps.push("openObject(efs, ids.folder)  // FOLDER", "listFolder(efs, result.folder)");
        const o = await openObject(efs, folderId);
        if (o.status !== "FOLDER") throw new Error(o.status);
        expect((await listFolder(efs, o.folder)).status).toBe("PRESENT");
      },
    );
    await record(
      "open-span",
      "openObject(big.bin, 20,000 bytes, span tree) → FILE, its open PRESENT; readRange(8150, 20) across a " +
        "chunk edge and readBytes → VERIFIED → openObject again (warm record cache)",
      { file: span },
      async (efs, steps) => {
        steps.push(
          "openObject(efs, ids.file)  // FILE; opened = result.open",
          "readRange(efs, opened.file, { offset: 8150n, length: 20n })",
          "readBytes(efs, opened.file)",
          "openObject(efs, ids.file)  // FILE again: the revision from the record cache, its header read for revisionPublisher",
        );
        const f = await fileOf(efs, span);
        expect((await readRange(efs, f, { offset: 8150n, length: 20n })).grade).toBe("VERIFIED");
        expect((await readBytes(efs, f)).grade).toBe("VERIFIED");
        expect((await fileOf(efs, span)).revisionPublisher).toBe(f.revisionPublisher); // warm
      },
    );

    // open-external-https: a file whose only location is a publisher's https:// URL, published here as the
    // fixture principal (so the default Lens sees it). The https half is plain fetch, not RPC: a replay must route
    // HTTPS_URL to serve HTTPS_TEXT.
    const HTTPS_URL = "https://files.example/hello.txt";
    const HTTPS_TEXT = new TextEncoder().encode("hello from a gateway\n");
    const owner = privateKeyToAccount(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", // anvil dev key #0: public, test only
    );
    const plainEfs = createEfs({ rpcs: [fixture.rpcUrl], deployment });
    const w = await createWriter(plainEfs, {
      authorizer: { kind: "local", profile: "direct", account: owner },
      journal: memoryJournal(),
    });
    const docs = (deployment as unknown as { seed: { root: { directoryRecordId: Hex } } }).seed.root
      .directoryRecordId;
    const put = putExternal(
      plainEfs,
      w.principal,
      docs,
      "hello.txt",
      { length: BigInt(HTTPS_TEXT.length), sha256: sha256(HTTPS_TEXT), locator: HTTPS_URL },
      keccak256(toHex("fixture-https-hello")),
    );
    const p = await w.planActions(put);
    if (p.status !== "PLANNED") throw new Error(p.status);
    expect((await w.run(p.plan)).reconcile?.outcome).toBe("COMMITTED");
    const serveHttps: FetchLike = async (url, init) =>
      url === HTTPS_URL
        ? {
            ok: true,
            status: 200,
            headers: {
              get: (n: string) => (n === "content-length" ? String(HTTPS_TEXT.length) : null),
            },
            text: async () => "",
            arrayBuffer: async () => HTTPS_TEXT.slice().buffer,
          }
        : (globalThis.fetch as unknown as FetchLike)(url, init);
    await record(
      "open-external-https",
      "openObject(hello.txt, external at a publisher https:// URL) → FILE, its open PRESENT → readBytes with the default policy " +
        "(POLICY_BLOCKED, blockedOrigins [https://files.example], nothing fetched) → readBytes with " +
        "{ allowOrigins: ['https://files.example'] } → VERIFIED → openObject again (warm record cache). Route ids.httpsUrl to serve ids.httpsText.",
      { file: put.file, httpsUrl: HTTPS_URL, httpsText: "hello from a gateway\n" },
      async (efs, steps) => {
        steps.push(
          "openObject(efs, ids.file)  // FILE; opened = result.open",
          "readBytes(efs, opened.file)  // POLICY_BLOCKED",
          "readBytes(efs, opened.file, { allowOrigins: ['https://files.example'] })  // VERIFIED",
          "openObject(efs, ids.file)  // FILE again: the revision from the record cache, its header read for revisionPublisher",
        );
        const f = await fileOf(efs, put.file);
        const blocked = await readBytes(efs, f);
        expect(blocked.grade).toBe("POLICY_BLOCKED");
        expect(blocked.blockedOrigins).toEqual(["https://files.example"]);
        const once = await readBytes(efs, f, { allowOrigins: ["https://files.example"] });
        expect(once.grade).toBe("VERIFIED");
        const again = await fileOf(efs, put.file); // warm: the record cache's body, its header read here
        expect(again.revisionPublisher).toBe(f.revisionPublisher);
      },
      serveHttps,
    );
  });
});

/**
 * Edit-flow transcripts for the client's e2e: an RPC half (the SDK's JSON-RPC traffic) and a wallet half (every
 * EIP-1193 request the writer made of the wallet), recorded from one real edit of the seeded readme.txt as the
 * fixture principal (anvil #0, unlocked). Replay with replayFetch(t) for createEfs({ fetch }) and replayProvider(t) as
 * the wallet, following `steps` exactly (same calls, same options). Chain-side events between steps (blocks mined)
 * are already in the recorded answers. Recorded only by this tool; never edited by hand.
 */
describe.runIf(RECORD)("record edit-flow transcripts", () => {
  const RPC_OUT = join(OUT, "rpc");
  const FIXTURE_ACCOUNT = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266" as Hex; // anvil #0: the seed's author
  const readme = subject("readme.txt");
  const chain = async (method: string, params: unknown[] = []): Promise<unknown> => {
    const res = await fetch(fixture.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const j = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };
  /** The wallet: anvil's unlocked account #0. `loseResponse`: broadcast, then fail as a dropped connection. */
  const anvilWallet = (o: { loseResponse?: boolean } = {}): Eip1193Like => ({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [FIXTURE_ACCOUNT];
      const out = await chain(method, (params as unknown[] | undefined) ?? []);
      if (method === "eth_sendTransaction" && o.loseResponse)
        throw new Error("the connection to the wallet was lost");
      return out;
    },
  });
  const flow = async (
    name: string,
    note: string,
    run: (ctx: {
      /** A fresh client (a page load) recording into this transcript. */
      client: () => ReturnType<typeof createEfs>;
      wallet: (o?: { loseResponse?: boolean }) => Eip1193Like;
      steps: string[];
      ids: Record<string, string>;
    }) => Promise<void>,
  ) => {
    const rec = recordingFetch(globalThis.fetch as unknown as FetchLike);
    const walletCalls: NonNullable<RpcTranscript["wallet"]>[number][] = [];
    const steps: string[] = [];
    const ids: Record<string, string> = { file: readme, account: FIXTURE_ACCOUNT };
    await run({
      client: () => createEfs({ rpcs: [fixture.rpcUrl], deployment, fetch: rec.fetch }),
      wallet: (o) => {
        const r = recordingProvider(anvilWallet(o));
        return {
          // every page load's wallet appends to one list, in request order (entries are filled as they settle)
          request: (args) => {
            const p = r.provider.request(args);
            walletCalls.push(...r.calls.splice(0));
            return p;
          },
        };
      },
      steps,
      ids,
    });
    const t: RpcTranscript = {
      schema: "efs-sdk-rpc-transcript/1",
      case: name,
      note,
      contractsCommit: PROTOCOL_INPUTS.contractsCommit,
      ids,
      steps,
      calls: rec.calls,
      wallet: walletCalls,
    };
    mkdirSync(RPC_OUT, { recursive: true });
    writeFileSync(join(RPC_OUT, `${name}.json`), `${JSON.stringify(t, null, 2)}\n`);
  };
  /** open → planEditFile → (the caller sends). Returns the plan and fills ids. */
  const planEdit = async (
    efs: ReturnType<typeof createEfs>,
    writer: Parameters<typeof planEditFile>[1],
    text: string,
    ids: Record<string, string>,
  ) => {
    const opened = await openFile(efs, { kind: "file", subject: readme });
    if (opened.status !== "PRESENT") throw new Error(opened.status);
    ids["base"] = opened.file.revision;
    ids["text"] = text;
    const edit = await planEditFile(efs, writer, {
      file: { kind: "file", subject: readme },
      base: { kind: "revision", recordId: opened.file.revision },
      content: new TextEncoder().encode(text),
    });
    if (edit.status !== "PLANNED") throw new Error(edit.status);
    expect(edit.review).toMatchObject({ parts: 1, guard: "own-head", visibleInLens: true });
    ids["revision"] = edit.review.revision;
    return edit;
  };
  const OPEN =
    "const opened = await openFile(efs, { kind: 'file', subject: ids.file })  // PRESENT, revision ids.base";
  const PLAN =
    "const edit = await planEditFile(efs, writer, { file: { kind: 'file', subject: ids.file }, base: { kind: 'revision', recordId: opened.file.revision }, content: utf8(ids.text) })  // PLANNED, 1 part, review.revision = ids.revision";
  const WRITER =
    "const writer = await createWriter(efs, { authorizer: { kind: 'eip1193', profile: 'direct', provider: wallet }, journal })";

  it("records edit-one-approval, edit-reload-resume and edit-confirming-final", async () => {
    await flow(
      "edit-one-approval",
      "Edit readme.txt with one wallet approval: open → planEditFile → runSequence → COMPLETE (final: false, " +
        "'Saved · confirming') → the new HEAD reads back.",
      async ({ client, wallet, steps, ids }) => {
        const efs = client();
        const journal = memoryJournal();
        steps.push("const efs = createEfs({ rpcs: [RPC], deployment, fetch })", WRITER, OPEN, PLAN);
        const writer = await createWriter(efs, {
          authorizer: { kind: "eip1193", profile: "direct", provider: wallet() },
          journal,
        });
        const edit = await planEdit(efs, writer, "Meeting moved to 11:00.\n", ids);
        steps.push("await writer.runSequence(edit.parts)  // COMPLETE 1 of 1, final: false");
        expect(await writer.runSequence(edit.parts)).toMatchObject({
          state: "COMPLETE",
          final: false,
        });
        steps.push(
          "await openFile(efs, { kind: 'file', subject: ids.file })  // PRESENT, revision ids.revision",
          "await readBytes(efs, reopened.file)  // VERIFIED, utf8(ids.text)",
        );
        const after = await openFile(efs, { kind: "file", subject: readme });
        if (after.status !== "PRESENT") throw new Error(after.status);
        expect(after.file.revision).toBe(ids["revision"]);
        expect((await readBytes(efs, after.file)).grade).toBe("VERIFIED");
      },
    );

    await flow(
      "edit-reload-resume",
      "The wallet broadcasts but its response is lost, and the page reloads while the transaction is pending: " +
        "runSequence → IN_FLIGHT; after the reload, pendingSequences lists it and resume settles it from the ledger " +
        "to COMPLETE with no second wallet request. Use settleMs: 0 on the first runSequence, as recorded.",
      async ({ client, wallet, steps, ids }) => {
        const journal: Journal = memoryJournal(); // the app's durable journal (IndexedDB in the client)
        await chain("evm_setAutomine", [false]); // the transaction stays pending across the reload
        try {
          const efs = client();
          steps.push(
            "// page load 1",
            "const efs = createEfs({ rpcs: [RPC], deployment, fetch })",
            WRITER,
            OPEN,
            PLAN,
          );
          const writer = await createWriter(efs, {
            authorizer: {
              kind: "eip1193",
              profile: "direct",
              provider: wallet({ loseResponse: true }),
            },
            journal,
          });
          const edit = await planEdit(efs, writer, "Meeting moved to 11:30.\n", ids);
          steps.push(
            "await writer.runSequence(edit.parts, { settleMs: 0 })  // IN_FLIGHT: the wallet's response was lost (RESPONSE_LOST), the transaction is pending",
          );
          const first = await writer.runSequence(edit.parts, { settleMs: 0 });
          expect(first).toMatchObject({ state: "IN_FLIGHT", committed: 0 });
          await chain("evm_mine");
        } finally {
          await chain("evm_setAutomine", [true]);
        }
        const efs = client();
        steps.push(
          "// page load 2 (the pending transaction was mined meanwhile): a new client and writer over the same journal",
          "const efs = createEfs({ rpcs: [RPC], deployment, fetch })",
          WRITER,
          "const [open] = await writer.pendingSequences()  // IN_FLIGHT, 0 of 1",
          "await writer.resume(open.sequenceId)  // COMPLETE 1 of 1, final: false; the wallet is not asked again",
        );
        const writer = await createWriter(efs, {
          authorizer: { kind: "eip1193", profile: "direct", provider: wallet() },
          journal,
        });
        const [open] = await writer.pendingSequences();
        expect(open).toMatchObject({ state: "IN_FLIGHT", committed: 0, total: 1 });
        if (!open) throw new Error("no open sequence");
        expect(await writer.resume(open.sequenceId)).toMatchObject({
          state: "COMPLETE",
          final: false,
        });
      },
    );

    await flow(
      "edit-confirming-final",
      "An edit saves ('Saved · confirming', final: false); once its block is finalized, reconcileSequence turns it " +
        "final ('Saved') and pendingSequences no longer lists it. Neither call uses the wallet.",
      async ({ client, wallet, steps, ids }) => {
        const efs = client();
        const journal = memoryJournal();
        steps.push("const efs = createEfs({ rpcs: [RPC], deployment, fetch })", WRITER, OPEN, PLAN);
        const writer = await createWriter(efs, {
          authorizer: { kind: "eip1193", profile: "direct", provider: wallet() },
          journal,
        });
        const edit = await planEdit(efs, writer, "Meeting moved to 12:00.\n", ids);
        steps.push("const saved = await writer.runSequence(edit.parts)  // COMPLETE, final: false");
        const saved = await writer.runSequence(edit.parts);
        expect(saved).toMatchObject({ state: "COMPLETE", final: false });
        await chain("anvil_mine", ["0x50"]); // the fixture finalizes 64 blocks behind the head
        steps.push(
          "// the chain finalizes the block",
          "await writer.reconcileSequence(saved.sequenceId)  // COMPLETE, final: true",
          "await writer.pendingSequences()  // []",
        );
        expect(await writer.reconcileSequence(saved.sequenceId)).toMatchObject({
          state: "COMPLETE",
          final: true,
        });
        expect(await writer.pendingSequences()).toEqual([]);
      },
    );
  });
});
