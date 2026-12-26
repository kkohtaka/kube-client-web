import { createClient, defineResource, type KubeObject } from "../../../src/index.ts";
import type { Entry, PageRecord } from "./record.ts";

/**
 * Runs an informer for ConfigMaps and writes down what the page goes through:
 * when it is hidden and shown, when its timer fires late, which requests it
 * makes and what the informer reports. It does nothing else, so that the
 * driver only has to put the tab in the background, bring it back and read
 * `window.record`.
 *
 * The query string says what to follow: `namespace`, `labelSelector` and
 * `reconnectAfterHiddenMs`. The API server is reached through the dev server
 * under /k8s, which adds the token, so the page holds none.
 */

const tickMs = 100;
const record: PageRecord = { tickMs, entries: [] };
window.record = record;

function note(entry: Entry): void {
  record.entries.push(entry);
}

note({ at: Date.now(), type: "visibility", state: document.visibilityState });
document.addEventListener("visibilitychange", () => {
  note({ at: Date.now(), type: "visibility", state: document.visibilityState });
});

// A timer due every tickMs. A tick that comes more than twice as late as
// that is a gap: the browser slowed the page's timers down or stopped them.
let lastTick = performance.now();
setInterval(() => {
  const now = performance.now();
  const ms = Math.round(now - lastTick);
  lastTick = now;
  if (ms > 2 * tickMs) {
    note({ at: Date.now(), type: "gap", ms });
  }
}, tickMs);

const params = new URLSearchParams(location.search);
const namespace = params.get("namespace") ?? undefined;
const labelSelector = params.get("labelSelector") ?? undefined;
const reconnectAfterHiddenMs = Number(params.get("reconnectAfterHiddenMs") ?? "10000");

const client = createClient({
  baseUrl: `${location.origin}/k8s`,
  fetch: (input, init) => {
    if (init?.method === undefined || init.method === "GET") {
      // The informer lists in pages of 500, so a list of one object is the
      // one that confirms a watch open.
      const query = new URL(String(input)).searchParams;
      const type =
        query.get("watch") === "true" ? "watch" : query.get("limit") === "1" ? "confirm" : "list";
      note({ at: Date.now(), type });
    }
    return fetch(input, init);
  },
});
const informer = client
  .resource(defineResource<KubeObject>({ version: "v1", resource: "configmaps", namespaced: true }))
  .informer({ namespace, labelSelector, reconnectAfterHiddenMs });
informer.on("add", (object) => {
  note({ at: Date.now(), type: "add", name: object.metadata?.name ?? "" });
});
informer.on("update", (object) => {
  note({ at: Date.now(), type: "update", name: object.metadata?.name ?? "" });
});
informer.on("delete", (object) => {
  note({ at: Date.now(), type: "delete", name: object.metadata?.name ?? "" });
});
informer.on("error", (error) => {
  note({ at: Date.now(), type: "error", message: String(error) });
});
informer.on("connection", (connection) => {
  const error = connection.state === "reconnecting" ? { error: String(connection.error) } : {};
  note({ at: Date.now(), type: "connection", state: connection.state, ...error });
});
informer.start().then(
  () => note({ at: Date.now(), type: "synced" }),
  (error: unknown) => note({ at: Date.now(), type: "error", message: String(error) }),
);
