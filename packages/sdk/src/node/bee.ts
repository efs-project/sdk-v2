// SPDX-License-Identifier: MIT
// The mock Bee (`@efs/sdk/testing` mockBee) over real HTTP, for end-to-end tests that start it beside a dev chain.
// Listens on 127.0.0.1 only. Tests only: never a Bee.
import { createServer } from "node:http";
import { type MockBee, mockBee } from "../testing/bee.js";

export interface ServedMockBee {
  /** The origin to configure, e.g. "http://127.0.0.1:41633". */
  url: string;
  /** The mock: switch `mode`, read `uploads`, add `stamps`. */
  bee: MockBee;
  close(): Promise<void>;
}

/** Serve a fresh mock Bee on 127.0.0.1 (`port` 0, the default, picks a free one). */
export function serveMockBee(o: { port?: number } = {}): Promise<ServedMockBee> {
  const bee = mockBee();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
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
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        bee,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
