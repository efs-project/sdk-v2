// SPDX-License-Identifier: MIT
// Private staging in the Origin Private File System for acquireFile (issue 97 draft, not exported): main-thread
// `FileSystemFileHandle.createWritable()`, Chromium first. Trusted host code, never View code.
//
//   - One unique backing file per acquisition (`acq-` + 128 random bits) in one OPFS directory (default
//     "efs-staging"). No digest-named rename and no sweep of any kind on start: two tabs acquiring the same bytes
//     each own their own file, and nothing here deletes a file it did not make.
//   - A Web Lock named for the file is held from `begin` until `release()`/`discard()`: the ownership a future reaper
//     can test (a file whose lock nobody holds is abandoned). There is no reaper in this draft.
//   - `finalize` closes the writable, then calls `getFile()` ONCE: that File is the snapshot. A File from OPFS refuses
//     to read (NotReadableError) once its file changes underneath; it never yields the new bytes.
//   - `discard`/`release` abort the writable if it is open, remove the file and release the lock; a second call is a
//     no-op (the first call's promise).
//   - A begin that fails after it made the file removes it; if that removal fails it rejects with
//     StagingRollbackError (never a clean refusal). An entry already absent is clean. The lock is released either way.
import type { AbortSignalLike } from "../core/errors.js";
import { EfsFault, throwIfAborted } from "../core/errors.js";
import type { StagedSnapshot, Staging, StagingAttempt } from "../files/acquire.js";
import { StagingRollbackError } from "../files/acquire.js";

export interface OpfsStagingOptions {
  /** The OPFS directory under the origin's root. Default "efs-staging". One path segment. */
  dir?: string;
}

interface WritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}
interface FileHandleLike {
  createWritable(o?: { keepExistingData?: boolean }): Promise<WritableLike>;
  getFile(): Promise<File>;
}
interface DirLike {
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirLike>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
}
interface StorageLike {
  getDirectory?(): Promise<DirLike>;
  estimate?(): Promise<{ quota?: number; usage?: number }>;
}
interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}
interface CryptoLike {
  getRandomValues<T extends Uint8Array>(a: T): T;
}

const env = () =>
  globalThis as unknown as {
    navigator?: { storage?: StorageLike; locks?: LockManagerLike };
    crypto?: CryptoLike;
  };

const randomName = (): string => {
  const c = env().crypto;
  if (!c) throw new Error("no crypto.getRandomValues for a staging name");
  let h = "acq-";
  for (const b of c.getRandomValues(new Uint8Array(16))) h += b.toString(16).padStart(2, "0");
  return h;
};

const isNotFound = (e: unknown): boolean =>
  (e as { name?: unknown } | null)?.name === "NotFoundError";

/** Hold a Web Lock until the returned function is called. Resolves once the lock is granted. */
async function holdLock(locks: LockManagerLike, name: string): Promise<() => void> {
  let let_go: () => void = () => {};
  const held = new Promise<void>((r) => {
    let_go = r;
  });
  await new Promise<void>((granted, refused) => {
    locks
      .request(name, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          refused(new Error(`staging lock ${name} is already held`));
          return;
        }
        granted();
        await held;
      })
      .catch(refused);
  });
  return let_go;
}

/** Private OPFS staging for acquireFile. */
export function opfsStaging(o: OpfsStagingOptions = {}): Staging<File> {
  const dirName = o.dir ?? "efs-staging";
  if (
    typeof dirName !== "string" ||
    dirName === "" ||
    /[/\\]/.test(dirName) ||
    dirName === "." ||
    dirName === ".."
  )
    throw new EfsFault("MISUSE", "opfsStaging dir is one non-empty path segment");
  return {
    async estimate() {
      const e = await env().navigator?.storage?.estimate?.();
      if (!e || typeof e.quota !== "number" || typeof e.usage !== "number") return undefined;
      return { free: BigInt(Math.max(0, Math.floor(e.quota - e.usage))) };
    },
    async begin({ signal }: { signal?: AbortSignalLike }): Promise<StagingAttempt<File>> {
      throwIfAborted(signal);
      const nav = env().navigator;
      const storage = nav?.storage;
      if (!storage?.getDirectory) throw new Error("OPFS is not available in this context");
      const locks = nav?.locks;
      if (!locks) throw new Error("Web Locks are not available in this context");
      const name = randomName();
      const letGo = await holdLock(locks, `efs-staging:${dirName}/${name}`);
      let dir: DirLike | undefined;
      let handle: FileHandleLike | undefined;
      let writable: WritableLike | undefined;
      try {
        dir = await (await storage.getDirectory()).getDirectoryHandle(dirName, { create: true });
        handle = await dir.getFileHandle(name, { create: true });
        writable = await handle.createWritable({ keepExistingData: false });
        throwIfAborted(signal);
      } catch (e) {
        // Roll back what this begin made. A removal that fails is reported (never a clean refusal); an entry already
        // absent is clean. The lock is released either way.
        let left: { why: unknown } | undefined;
        try {
          const w = writable;
          writable = undefined;
          try {
            await w?.abort();
          } catch {
            // the removal below decides whether anything is left
          }
          // Even without a handle: getFileHandle may have made the entry before it failed (absent is clean).
          if (dir)
            try {
              await dir.removeEntry(name);
            } catch (r) {
              if (!isNotFound(r)) left = { why: r };
            }
        } finally {
          letGo();
        }
        if (left) throw new StagingRollbackError(e, left.why);
        throw e;
      }
      const d = dir;
      const h = handle;
      let ending: Promise<void> | undefined;
      /** Abort the writable if open, remove the file, release the lock. Once. */
      const end = (): Promise<void> => {
        ending ??= (async () => {
          try {
            const w = writable;
            writable = undefined;
            await w?.abort().catch(() => {});
            await d.removeEntry(name).catch((e: unknown) => {
              if (!isNotFound(e)) throw e;
            });
          } finally {
            letGo();
          }
        })();
        return ending;
      };
      return {
        async write(chunk) {
          const w = writable;
          if (!w || ending) throw new Error("the staging attempt is finalized or discarded");
          await w.write(chunk);
          return chunk.length;
        },
        async finalize(): Promise<StagedSnapshot<File>> {
          const w = writable;
          if (!w || ending) throw new Error("the staging attempt is finalized or discarded");
          await w.close();
          writable = undefined;
          const snapshot = await h.getFile(); // once: this File is the snapshot
          return { snapshot, release: end };
        },
        discard: end,
      };
    },
  };
}
