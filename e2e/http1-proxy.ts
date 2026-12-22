import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Http1Proxy {
  /** Where the browser reaches the API server through the proxy. */
  url: string;
  close(): Promise<void>;
}

/**
 * Starts a proxy in front of the API server that speaks only HTTP/1.1 to the
 * browser, over TLS as the API server does, and passes requests and answers
 * through unchanged. It lets the tests compare what a browser makes of the
 * same answer over HTTP/1.1 and over HTTP/2 (e2e/unauthenticated.test.ts).
 * Its certificate is made for the run; the browsers of the tests ignore
 * certificate errors, as they do for the API server's.
 */
export async function startHttp1Proxy(apiServer: string): Promise<Http1Proxy> {
  const dir = await mkdtemp(join(tmpdir(), "kube-client-web-proxy-"));
  let key: Buffer;
  let cert: Buffer;
  try {
    await run("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-keyout",
      join(dir, "tls.key"),
      "-out",
      join(dir, "tls.crt"),
    ]);
    key = await readFile(join(dir, "tls.key"));
    cert = await readFile(join(dir, "tls.crt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const upstream = new URL(apiServer);
  // Node's HTTPS server offers no HTTP/2; naming the protocol makes sure.
  const server = createServer({ key, cert, ALPNProtocols: ["http/1.1"] }, (incoming, outgoing) => {
    const forwarded = request(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        method: incoming.method,
        path: incoming.url,
        headers: { ...incoming.headers, host: upstream.host },
        // kind's API server certificate is signed by a cluster-local CA.
        rejectUnauthorized: false,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    forwarded.on("error", (error) => outgoing.destroy(error));
    // A request the browser gave up on ends upstream too.
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `https://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
