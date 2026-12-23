import { resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushHeaders } from "../dev-proxy.ts";
import { createConfigMap, kubectl, serviceAccount } from "../kubectl.ts";
import { type RealFirefox, startFirefox, type Tab } from "./firefox.ts";
import type { Entry, PageRecord } from "./page/record.ts";

/**
 * An informer in a tab that real Firefox has put in the background because
 * another tab came to the front, against the kind cluster. The page in
 * ./page records what it sees; the tests only switch tabs, wait and read the
 * record. Compare e2e/background.test.ts, which can only pretend.
 */

const namespace = "kube-client-web-e2e";

let server: ViteDevServer;
let url: string;
let browser: RealFirefox;
/** The tab brought to the front to cover the page's, opened once. */
let cover: Tab | undefined;
const leftovers: string[] = [];

beforeAll(async () => {
  const apiServer = await kubectl(
    "config",
    "view",
    "--minify",
    "-o",
    "jsonpath={.clusters[0].cluster.server}",
  );
  const token = await kubectl("-n", "default", "create", "token", serviceAccount, "--duration=10m");
  server = await createServer({
    configFile: false,
    root: resolve(import.meta.dirname, "page"),
    logLevel: "warn",
    server: {
      host: "127.0.0.1",
      // No WebSocket server, so no hot reloading: a page with an open
      // WebSocket is throttled less in the background, and a reload would
      // lose the record. Vite's client still comes with the page; it fails
      // to connect and logs that.
      ws: false,
      proxy: {
        // Through the dev server, Firefox neither has to trust the API
        // server's certificate nor needs CORS, and the token stays out of the
        // page.
        "/k8s": {
          target: apiServer,
          secure: false,
          changeOrigin: true,
          rewrite: (path: string) => path.replace(/^\/k8s/, ""),
          headers: { Authorization: `Bearer ${token}` },
          configure: flushHeaders,
        },
      },
    },
  });
  await server.listen();
  const local = server.resolvedUrls?.local[0];
  if (!local) {
    throw new Error("the dev server did not report its address");
  }
  url = local;
  browser = await startFirefox();
});

afterAll(async () => {
  await browser?.quit();
  await server?.close();
  if (leftovers.length > 0) {
    await kubectl("-n", namespace, "delete", "configmap", ...leftovers, "--ignore-not-found");
  }
});

/** A name, and labels and a selector that match only what the calling test creates. */
function isolate(): { name: () => string; labels: Record<string, string>; labelSelector: string } {
  const id = Math.random().toString(36).slice(2, 10);
  let count = 0;
  return {
    name: () => {
      const name = `real-${id}-${++count}`;
      leftovers.push(name);
      return name;
    },
    labels: { "e2e-real": id },
    labelSelector: `e2e-real=${id}`,
  };
}

async function read(tab: Tab): Promise<PageRecord> {
  return JSON.parse(String(await tab.evaluate("JSON.stringify(window.record)"))) as PageRecord;
}

/** Reads the record until it satisfies the check, so a failure shows the record. */
async function until(
  tab: Tab,
  check: (record: PageRecord) => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<PageRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await read(tab);
    if (check(record)) {
      return record;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; the page recorded:\n${show(record)}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

function show(record: PageRecord): string {
  const start = record.entries[0]?.at ?? 0;
  return record.entries
    .map(({ at, ...entry }) => `${String(at - start).padStart(7)} ms ${JSON.stringify(entry)}`)
    .join("\n");
}

function of<T extends Entry["type"]>(record: PageRecord, type: T): (Entry & { type: T })[] {
  return record.entries.filter((entry): entry is Entry & { type: T } => entry.type === type);
}

function visibility(record: PageRecord): DocumentVisibilityState | undefined {
  return of(record, "visibility").at(-1)?.state;
}

function added(record: PageRecord, name: string): Entry | undefined {
  return of(record, "add").find((entry) => entry.name === name);
}

/** Whether two ticks in a row, with none on time between them, came 500 ms late or more. */
function throttled(gaps: { at: number; ms: number }[]): boolean {
  return gaps.some((gap, i) => {
    const previous = gaps[i - 1];
    return (
      previous !== undefined &&
      previous.ms >= 500 &&
      gap.ms >= 500 &&
      // The tick before this one was the previous gap's.
      gap.at - previous.at <= gap.ms + 50
    );
  });
}

/** Opens the page in the tab the session started with and waits until it watches. */
async function openPage(labelSelector: string, reconnectAfterHiddenMs: number): Promise<Tab> {
  const query = new URLSearchParams({
    namespace,
    labelSelector,
    reconnectAfterHiddenMs: String(reconnectAfterHiddenMs),
  });
  const tab = browser.first;
  await tab.activate();
  await tab.navigate(`${url}?${query}`);
  await until(
    tab,
    (record) => of(record, "synced").length === 1 && of(record, "watch").length === 1,
    "the informer to list and watch",
  );
  return tab;
}

/** Brings another tab to the front and waits until the page's tab is hidden. */
async function hide(tab: Tab): Promise<number> {
  if (cover) {
    await cover.activate();
  } else {
    cover = await browser.openTab("about:blank");
  }
  const record = await until(tab, (r) => visibility(r) === "hidden", "the tab to be hidden");
  return of(record, "visibility").at(-1)?.at ?? Date.now();
}

describe("an informer in a background tab of real Firefox", () => {
  it("is told the tab is hidden, keeps receiving changes, and replaces its watch on return", async () => {
    const { name, labels, labelSelector } = isolate();
    const [during, after] = [name(), name()];
    // As short as the test allows: waiting for the slowed-down timer and
    // for the change made while hidden takes longer than this anyway.
    const reconnectAfterHiddenMs = 1000;
    const tab = await openPage(labelSelector, reconnectAfterHiddenMs);

    const hiddenAt = await hide(tab);
    // Make the change once Firefox treats the page as one in the background,
    // which Playwright's builds never do: its timer, due every 100 ms, has
    // come half a second late or more twice in a row. A single stall, such as from
    // opening a tab, would not do that; Firefox's limit for a background tab
    // is a second.
    await until(
      tab,
      (r) => throttled(of(r, "gap").filter((gap) => gap.at > hiddenAt)),
      "the page's timer to be slowed down while hidden",
    );
    await createConfigMap(namespace, during, labels);
    let record = await until(
      tab,
      (r) => added(r, during) !== undefined,
      "the change made while hidden",
    );
    // It arrived while the tab was hidden, over the watch the page opened first.
    expect(visibility(record)).toBe("hidden");
    expect(of(record, "watch")).toHaveLength(1);

    const wait = hiddenAt + reconnectAfterHiddenMs + 200 - Date.now();
    await new Promise((done) => setTimeout(done, Math.max(0, wait)));
    await tab.activate();
    record = await until(tab, (r) => of(r, "watch").length === 2, "a new watch after the return");
    const shownAt = of(record, "visibility").at(-1);
    expect(shownAt?.state).toBe("visible");
    expect(of(record, "watch")[1]?.at).toBeGreaterThanOrEqual(shownAt?.at ?? Number.NaN);

    await createConfigMap(namespace, after, labels);
    record = await until(
      tab,
      (r) => added(r, after) !== undefined,
      "the change made after the return",
    );
    // The new watch resumed where the old one was: nothing was listed again,
    // and replacing a watch is not an error.
    expect(of(record, "list")).toHaveLength(1);
    expect(of(record, "watch")).toHaveLength(2);
    expect(of(record, "error")).toEqual([]);
    // For whoever reads the log of a run: how Firefox treated the page's timer.
    console.info(`what the page recorded:\n${show(record)}`);
  });

  it("keeps its watch when the tab was hidden for less than reconnectAfterHiddenMs", async () => {
    const { name, labels, labelSelector } = isolate();
    const later = name();
    const tab = await openPage(labelSelector, 60_000);

    await hide(tab);
    await tab.activate();
    await until(tab, (r) => visibility(r) === "visible", "the tab to be visible again");
    await createConfigMap(namespace, later, labels);
    const record = await until(
      tab,
      (r) => added(r, later) !== undefined,
      "the change after the return",
    );
    expect(of(record, "list")).toHaveLength(1);
    expect(of(record, "watch")).toHaveLength(1);
    expect(of(record, "error")).toEqual([]);
  });
});
