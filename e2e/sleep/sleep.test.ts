import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConfigMap, kubectl, serviceAccount } from "../kubectl.ts";
import { startFirefox } from "../real/firefox.ts";
import type { Entry, PageRecord } from "../real/page/record.ts";

/**
 * An informer in a page while the machine sleeps and wakes, in Chromium and
 * real Firefox. The machine is the VM that e2e/sleep/run.sh makes; the
 * browser, this test and the cluster all sleep in it. It is put to sleep with
 * the kernel's suspend test mode: logind announces the sleep as for a real
 * one, every process is frozen and the devices, the network card among them,
 * are suspended; after the time given the kernel resumes by itself. Unlike
 * after a real sleep, both clocks keep counting, and the page is not hidden.
 *
 * The page is the one of the real project (e2e/real/page), which records what
 * it sees; its timer shows the sleep as one gap as long as the sleep.
 */

const run = promisify(execFile);
const namespace = "kube-client-web-e2e";
const sleepSeconds = 20;

/** Opens a URL in a fresh browser and evaluates expressions in the page. */
interface Driver {
  evaluate(expression: string): Promise<unknown>;
  quit(): Promise<void>;
}

const drivers = {
  async chromium(url) {
    // Chromium itself, headless, not the separate headless shell that
    // Playwright launches by default.
    const browser = await chromium.launch({ channel: "chromium" });
    try {
      const page = await browser.newPage();
      await page.goto(url);
      return { evaluate: (expression) => page.evaluate(expression), quit: () => browser.close() };
    } catch (error) {
      await browser.close();
      throw error;
    }
  },
  async firefox(url) {
    const browser = await startFirefox();
    try {
      await browser.first.navigate(url);
      return { evaluate: (expression) => browser.first.evaluate(expression), quit: browser.quit };
    } catch (error) {
      await browser.quit();
      throw error;
    }
  },
} satisfies Record<string, (url: string) => Promise<Driver>>;

let server: ViteDevServer;
let url: string;
const leftovers: string[] = [];

beforeAll(async () => {
  // Suspending, even in test mode, freezes the machine and suspends its
  // devices: never on a machine other than the VM made for it.
  if (process.env.E2E_SLEEP_GUEST !== "1") {
    throw new Error("these tests put the machine to sleep; run them with e2e/sleep/run.sh");
  }
  const apiServer = await kubectl(
    "config",
    "view",
    "--minify",
    "-o",
    "jsonpath={.clusters[0].cluster.server}",
  );
  const token = await kubectl("-n", "default", "create", "token", serviceAccount, "--duration=10m");
  // As in e2e/real/background.test.ts: the dev server adds the token, so the
  // page holds none and needs neither CORS nor the cluster's CA.
  server = await createServer({
    configFile: false,
    root: resolve(import.meta.dirname, "../real/page"),
    logLevel: "warn",
    server: {
      host: "127.0.0.1",
      ws: false,
      proxy: {
        "/k8s": {
          target: apiServer,
          secure: false,
          changeOrigin: true,
          rewrite: (path: string) => path.replace(/^\/k8s/, ""),
          headers: { Authorization: `Bearer ${token}` },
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
});

afterAll(async () => {
  await server?.close();
  if (leftovers.length > 0) {
    await kubectl("-n", namespace, "delete", "configmap", ...leftovers, "--ignore-not-found");
  }
});

async function read(driver: Driver): Promise<PageRecord> {
  return JSON.parse(String(await driver.evaluate("JSON.stringify(window.record)"))) as PageRecord;
}

/** Reads the record until it satisfies the check, so a failure shows the record. */
async function until(
  driver: Driver,
  check: (record: PageRecord) => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<PageRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await read(driver);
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

/** The timer's gap that the sleep made, if the machine has slept and woken. */
function sleep(record: PageRecord): { at: number; ms: number } | undefined {
  return of(record, "gap").find((gap) => gap.ms >= sleepSeconds * 800);
}

/** When the entry at the index happened; fails if there is none. */
function at(entries: Entry[], index: number): number {
  const entry = entries.at(index);
  if (entry === undefined) {
    throw new Error(`no entry ${index} in ${JSON.stringify(entries)}`);
  }
  return entry.at;
}

/** Puts this machine to sleep for sleepSeconds, in the kernel's suspend test mode. */
async function suspend(): Promise<void> {
  await run("sudo", [
    "-n",
    "sh",
    "-c",
    `echo devices > /sys/power/pm_test && echo ${sleepSeconds} > /sys/module/suspend/parameters/pm_test_delay`,
  ]);
  // Returns before the machine sleeps: logind first tells everyone who asked.
  await run("sudo", ["-n", "systemctl", "suspend"]);
}

/**
 * Opens the page, waits until it watches, sleeps, makes a change after waking
 * and waits until it arrives and fifteen seconds have passed since waking.
 * Times in the result are milliseconds since the epoch, on the page's clock,
 * which is this machine's.
 */
async function sleepAndWake(browser: keyof typeof drivers) {
  const id = Math.random().toString(36).slice(2, 10);
  const name = `sleep-${id}`;
  leftovers.push(name);
  const query = new URLSearchParams({ namespace, labelSelector: `e2e-sleep=${id}` });
  const driver = await drivers[browser](`${url}?${query}`);
  try {
    await until(
      driver,
      (r) => of(r, "synced").length === 1 && of(r, "watch").length === 1,
      "the informer to list and watch",
    );
    await suspend();
    const slept = await until(
      driver,
      (r) => sleep(r) !== undefined,
      "the machine to sleep and wake",
      (sleepSeconds + 60) * 1000,
    );
    const { at: wokeAt, ms: sleptMs } = sleep(slept) ?? { at: Number.NaN, ms: Number.NaN };
    const createdAt = Date.now();
    await createConfigMap(namespace, name, { "e2e-sleep": id });
    const arrived = (r: PageRecord) => of(r, "add").find((entry) => entry.name === name);
    let record = await until(
      driver,
      (r) => arrived(r) !== undefined,
      "the change made after waking",
    );
    const arrivedAt = arrived(record)?.at ?? Number.NaN;
    const watchesWhenArrived = of(record, "watch").filter((w) => w.at <= arrivedAt).length;
    await new Promise((done) => setTimeout(done, Math.max(0, wokeAt + 15_000 - Date.now())));
    record = await read(driver);
    // For whoever reads the log of a run.
    console.info(`${browser}, what the page recorded:\n${show(record)}`);
    return {
      record,
      sleptAt: wokeAt - sleptMs,
      wokeAt,
      arrivedAfterMs: arrivedAt - createdAt,
      watchesWhenArrived,
    };
  } finally {
    await driver.quit();
  }
}

describe("an informer while the machine sleeps and wakes", () => {
  it("in Chromium: the watch fails as the machine goes to sleep, and a new one opens on waking", async () => {
    const { record, sleptAt, wokeAt, arrivedAfterMs } = await sleepAndWake("chromium");
    const errors = of(record, "error");
    // Chromium ends its connections when it is told the machine goes to
    // sleep, before it is frozen, and the informer reports that. (Seen: one
    // error, and no retry before the freeze. A retry that came before it
    // would fail on waking, so it is allowed an error of its own then.)
    expect(at(errors, 0)).toBeLessThanOrEqual(sleptAt + 1000);
    expect(at(errors, -1)).toBeLessThanOrEqual(wokeAt + 1000);
    // It connects again once it runs again, and that watch holds.
    const watches = of(record, "watch");
    expect(at(watches, -1)).toBeGreaterThan(at(errors, -1));
    expect(at(watches, -1)).toBeLessThanOrEqual(wokeAt + 1000);
    expect(arrivedAfterMs).toBeLessThan(3000);
  });

  it("in Firefox: the watch outlives the sleep, and Firefox fails it itself a few seconds after waking", async () => {
    const { record, wokeAt, arrivedAfterMs, watchesWhenArrived } = await sleepAndWake("firefox");
    // Nothing happens as the machine goes to sleep, and the change made
    // after waking comes over the watch opened before.
    expect(watchesWhenArrived).toBe(1);
    expect(arrivedAfterMs).toBeLessThan(3000);
    // Some seconds later Firefox fails that connection (seen: about six), the
    // informer reports it once and opens a new watch at once.
    const errors = of(record, "error");
    expect(errors).toHaveLength(1);
    expect(at(errors, 0)).toBeGreaterThan(wokeAt + 2000);
    expect(at(errors, 0)).toBeLessThan(wokeAt + 15_000);
    const watches = of(record, "watch");
    expect(watches).toHaveLength(2);
    expect(at(watches, 1)).toBeGreaterThan(at(errors, 0));
    expect(at(watches, 1)).toBeLessThan(at(errors, 0) + 2000);
  });
});
