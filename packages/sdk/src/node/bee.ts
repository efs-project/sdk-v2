// SPDX-License-Identifier: MIT
// The mock Bee (`@efs/sdk/testing` mockBee) over real HTTP, for end-to-end tests that start it beside a dev chain.
import { createServer } from "node:http";
import { type MockBee, mockBee } from "../testing/bee.js";

export interface ServedMockBee {
  /** The origin to configure, e.g. "http://127.0.0.1:41633" (the same as `bee.origin`). */
  url: string;
  /** The mock: switch `mode` or `delayMs`, read `uploads` and `log`, add `stamps`. */
  bee: MockBee;
  close(): Promise<void>;
}

/** The most bytes a request body may carry (64 MiB, the mock's upload limit, plus room): more answers 413. */
const MAX_BODY = 65 * 1024 * 1024;

/**
 * Serve a fresh mock Bee (see mockBee) on 127.0.0.1 only, for tests: `port` 0, the default, picks a free one. It
 * answers CORS preflights and any origin, so a browser page can use it. Tests only: never a Bee.
 */
export async function serveMockBee(o: { port?: number } = {}): Promise<ServedMockBee> {
  let bee: MockBee | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (over || !bee) {
        res.writeHead(over ? 413 : 503);
        res.end();
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      bee
        .handle({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers,
          body: new Uint8Array(Buffer.concat(chunks)),
        })
        .then((out) => {
          res.writeHead(out.status, out.headers);
          res.end(Buffer.from(out.body));
        })
        .catch(() => {
          res.writeHead(500);
          res.end();
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  bee = mockBee({ origin: url });
  return {
    url,
    bee,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
