import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushHeaders } from "../dev-proxy.ts";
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
      // Dex's sign-in page has a certificate the browser does not trust.
      const page = await browser.newPage({ ignoreHTTPSErrors: true });
      await page.goto(url);
      return { evaluate: (expression) => page.evaluate(expression), quit: () => browser.close() };
    } catch (error) {
      await browser.close();
      throw error;
    }
  },
  async firefox(url) {
    const browser = await startFirefox({ acceptInsecureCerts: true });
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
function at(entries: { at: number }[], index: number): number {
  const entry = entries.at(index);
  if (entry === undefined) {
    throw new Error(`no entry ${index} in ${JSON.stringify(entries)}`);
  }
  return entry.at;
}

/** Puts this machine to sleep for some seconds, in the kernel's suspend test mode. */
async function suspend(seconds = sleepSeconds): Promise<void> {
  await run("sudo", [
    "-n",
    "sh",
    "-c",
    `echo devices > /sys/power/pm_test && echo ${seconds} > /sys/module/suspend/parameters/pm_test_delay`,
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
  it("in Chromium: the watch fails as the machine goes to sleep, and a new one opens on waking, with no error", async () => {
    const { record, sleptAt, wokeAt, arrivedAfterMs } = await sleepAndWake("chromium");
    // Chromium ends its connections when it is told the machine goes to
    // sleep, before it is frozen, and the informer says the watch was lost.
    const states = of(record, "connection");
    const lost = states.filter((c) => c.state === "reconnecting" && c.error !== "undefined");
    expect(at(lost, 0)).toBeLessThanOrEqual(sleptAt + 1000);
    // It connects again once it runs again, and that watch holds.
    const watches = of(record, "watch");
    expect(at(watches, -1)).toBeGreaterThan(at(lost, -1));
    expect(at(watches, -1)).toBeLessThanOrEqual(wokeAt + 1000);
    expect(arrivedAfterMs).toBeLessThan(3000);
    expect(states.at(-1)?.state).toBe("open");
    expect(at(states, -1)).toBeGreaterThan(at(lost, -1));
    expect(at(states, -1)).toBeLessThanOrEqual(wokeAt + 1000);
    // Chromium hands over the answer to a watch at once, so no list confirms
    // the new one open.
    expect(of(record, "confirm").filter((c) => c.at > at(lost, -1))).toEqual([]);
    // The new watch opened within five seconds of the page running again, so
    // the lost one is no error. (Seen: no retry before the freeze, which
    // would fail and be reported.)
    expect(of(record, "error")).toEqual([]);
  });

  it("in Firefox: the watch outlives the sleep, and Firefox fails it itself a few seconds after waking, with no error", async () => {
    const { record, wokeAt, arrivedAfterMs, watchesWhenArrived } = await sleepAndWake("firefox");
    // Nothing happens as the machine goes to sleep, and the change made
    // after waking comes over the watch opened before.
    expect(watchesWhenArrived).toBe(1);
    expect(arrivedAfterMs).toBeLessThan(3000);
    // Some seconds later Firefox fails that connection (seen: about six), and
    // the informer says so and requests a new watch at once.
    const states = of(record, "connection").map(({ at, state }) => ({ at, state }));
    expect(states.slice(0, 3).map((c) => c.state)).toEqual(["connecting", "open", "reconnecting"]);
    expect(at(states, 2)).toBeGreaterThan(wokeAt + 2000);
    expect(at(states, 2)).toBeLessThan(wokeAt + 15_000);
    const watches = of(record, "watch");
    expect(watches).toHaveLength(2);
    expect(at(watches, 1)).toBeGreaterThan(at(states, 2));
    expect(at(watches, 1)).toBeLessThan(at(states, 2) + 2000);
    // Firefox hands over the answer to the new watch only with its first
    // event or bookmark, which had not come when the record was read. The
    // informer confirms the watch open with a list after a second instead,
    // so it says the new watch is open within seconds of the loss.
    expect(states.map((c) => c.state)).toEqual(["connecting", "open", "reconnecting", "open"]);
    const confirms = of(record, "confirm").filter((c) => c.at > at(watches, 1));
    expect(at(confirms, 0)).toBeGreaterThan(at(watches, 1) + 900);
    expect(at(confirms, 0)).toBeLessThan(at(watches, 1) + 2000);
    expect(at(states, 3)).toBeGreaterThan(at(confirms, 0));
    expect(at(states, 3)).toBeLessThan(at(confirms, 0) + 1000);
    // The new watch was open within five seconds of the loss, so the lost
    // watch is no error.
    expect(at(states, 3)).toBeLessThan(at(states, 2) + 5000);
    expect(of(record, "error")).toEqual([]);
  });
});

/**
 * The demo (examples/demo), signed in through Dex, while the machine sleeps
 * for a minute longer than the ID token lives. What the page did is recorded
 * by a script the test puts in it once it is signed in and live (`recorder`).
 *
 * One browser at a time: Dex keeps one refresh token per user and client and
 * deletes the old one when the user signs in again (server/handlers.go of
 * Dex v2.41.1), so signing in in the second browser would end the session of
 * the first.
 */
describe("the demo, signed in through Dex, across a sleep longer than the ID token lives", () => {
  interface Recorded {
    at: number;
    type: string;
    text?: string;
    hidden?: boolean;
    ms?: number;
  }

  /** The ID token's lifetime in Dex, in seconds; see e2e/dex.yaml. */
  let lifetime: number;
  let demo: ViteDevServer | undefined;
  let url: string;
  const made: string[] = [];

  /**
   * Records in window.sleepRecord, with the time on the page's clock: the
   * entries the demo adds to its log (kind and text), whether it shows the
   * sign-in again, each request to the token endpoint (a renewal: the
   * sign-in's own came before), and the timer's gaps, one of which is the
   * sleep. The demo's status is left out: the informers' own record, in the
   * cases above, shows when a watch was lost and open again.
   */
  const recorder = `(() => {
    const record = { entries: [] };
    window.sleepRecord = record;
    const push = (entry, at = Date.now()) => record.entries.push({ at, ...entry });
    let last = Date.now();
    setInterval(() => {
      const now = Date.now();
      if (now - last > 2000) push({ type: "gap", ms: now - last }, now);
      last = now;
    }, 250);
    new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of change.addedNodes) {
          if (node instanceof HTMLLIElement) {
            const text = [...node.childNodes]
              .filter((child) => child.nodeType === Node.TEXT_NODE)
              .map((child) => child.textContent)
              .join("");
            push({ type: node.dataset.kind, text: text.replace(/^\\S+ /, "") });
          }
        }
      }
    }).observe(document.getElementById("log"), { childList: true });
    const signedOut = document.getElementById("signed-out");
    new MutationObserver(() => push({ type: "signed-out", hidden: signedOut.hidden }))
      .observe(signedOut, { attributes: true, attributeFilter: ["hidden"] });
    performance.setResourceTimingBufferSize(10000);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (new URL(entry.name).pathname === "/idp/dex/token") {
          push({ type: "token" }, Math.round(performance.timeOrigin + entry.startTime));
        }
      }
    }).observe({ type: "resource" });
    return true;
  })()`;

  /**
   * Evaluates the expression until the check passes. Errors, as while the page
   * navigates, count as not yet; a check may throw to give up at once.
   */
  async function poll<T>(
    driver: Driver,
    expression: string,
    check: (value: T) => boolean,
    what: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: unknown;
    for (;;) {
      try {
        last = await driver.evaluate(expression);
      } catch (error) {
        last = error;
      }
      if (!(last instanceof Error) && check(last as T)) {
        return last as T;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${what}; last: ${String(last)}`);
      }
      await new Promise((done) => setTimeout(done, 200));
    }
  }

  async function entries(driver: Driver): Promise<Recorded[]> {
    return JSON.parse(String(await driver.evaluate("JSON.stringify(window.sleepRecord.entries)")));
  }

  /** Signs in as the demo's user and waits until the page is live; returns when it was signed in. */
  async function signIn(driver: Driver): Promise<number> {
    await poll(
      driver,
      `!!document.getElementById("sign-in")?.offsetParent`,
      Boolean,
      "the sign-in button",
    );
    // Clicked after the evaluation returns: the click leaves the page.
    await driver.evaluate(`setTimeout(() => document.getElementById("sign-in").click()), true`);
    await poll(
      driver,
      `location.href.startsWith("https://127.0.0.1:5556/dex/") && !!document.querySelector('input[name="login"]')`,
      Boolean,
      "Dex's sign-in form",
    );
    await driver.evaluate(`setTimeout(() => {
      document.querySelector('input[name="login"]').value = "jane@example.com";
      document.querySelector('input[name="password"]').value = "password";
      document.querySelector('button[type="submit"]').click();
    }), true`);
    await poll(driver, `location.href`, (href: string) => href === url, "the way back to the demo");
    const signedInAt = Date.now();
    await poll(
      driver,
      `document.getElementById("status").dataset.state`,
      (state) => state === "synced",
      "the demo to be live",
    );
    return signedInAt;
  }

  /** Makes a namespace and returns when, on this machine's clock. */
  async function makeNamespace(): Promise<{ name: string; at: number }> {
    const name = `sleep-${Math.random().toString(36).slice(2, 10)}`;
    made.push(name);
    const at = Date.now();
    await kubectl("create", "namespace", name);
    return { name, at };
  }

  /** Waits until the page has drawn the namespace; one that does not come is for the test to report. */
  async function arrival(driver: Driver, name: string): Promise<void> {
    await poll(
      driver,
      "window.sleepRecord.entries.some((e) => e.type === 'add' && e.text === " +
        `${JSON.stringify(`namespace ${name}`)})`,
      Boolean,
      `namespace ${name}`,
    ).catch(() => undefined);
  }

  beforeAll(async () => {
    const config = await kubectl(
      "-n",
      "dex",
      "get",
      "configmap",
      "dex",
      "-o",
      "jsonpath={.data.config\\.yaml}",
    );
    const minutes = /^\s*idTokens:\s*(\d+)m\s*$/m.exec(config)?.[1];
    // At least ten minutes: the sleep then also outlasts the informers'
    // watches (timeoutSeconds of 300 to 600), which the API server ends on
    // waking, so in Firefox too the first request comes at once and renews
    // the token. At most fifteen, for the time the tests are given.
    if (minutes === undefined || Number(minutes) < 10 || Number(minutes) > 15) {
      throw new Error(
        `expected Dex to issue ID tokens for 10m to 15m, as e2e/dex.yaml says:\n${config}`,
      );
    }
    lifetime = Number(minutes) * 60;

    demo = await createServer({
      configFile: resolve(import.meta.dirname, "../../examples/demo/vite.config.ts"),
      logLevel: "warn",
      // Without hot reloading: Vite's client reloads the page when it finds
      // the server again after losing it, as it does after the sleep.
      // On the address of the server of the cases above, which still
      // listens, so that Vite takes the next port, not the same port on
      // another address that localhost may also name.
      server: { ws: false, host: "127.0.0.1" },
    });
    await demo.listen();
    const local = demo.resolvedUrls?.local[0];
    if (!local) {
      throw new Error("the demo's dev server did not report its address");
    }
    // Dex lets a public client redirect to localhost only, not to 127.0.0.1.
    url = local.replace("127.0.0.1", "localhost");
  });

  afterAll(async () => {
    await demo?.close();
    for (const name of made) {
      await kubectl("delete", "namespace", name, "--ignore-not-found", "--wait=false");
    }
  });

  /**
   * Signs in, sleeps for a minute longer than the ID token lives, makes a
   * namespace after waking and another fifteen seconds after waking, and
   * waits until both arrive. Times are on this machine's clock.
   */
  async function signedInSleep(browser: keyof typeof drivers) {
    const seconds = lifetime + 60;
    const driver = await drivers[browser](url);
    try {
      const signedInAt = await signIn(driver);
      await driver.evaluate(recorder);
      await suspend(seconds);
      const gap = await poll(
        driver,
        // The record is gone if the page was loaded again: no use waiting.
        "window.sleepRecord === undefined ? 'gone from ' + location.href : " +
          "JSON.stringify(window.sleepRecord.entries.find((e) => e.type === 'gap' && e.ms >= " +
          `${seconds * 800}) ?? null)`,
        (found: string) => {
          if (found.startsWith("gone")) {
            throw new Error(`the record is ${found}: the page was loaded again`);
          }
          return found !== "null";
        },
        "the machine to sleep and wake",
        (seconds + 120) * 1000,
      );
      const { at: wokeAt, ms: sleptMs } = JSON.parse(gap) as { at: number; ms: number };
      const first = await makeNamespace();
      await arrival(driver, first.name);
      await new Promise((done) => setTimeout(done, Math.max(0, wokeAt + 15_000 - Date.now())));
      const second = await makeNamespace();
      await arrival(driver, second.name);
      const record = await entries(driver);
      const signedOut = await driver.evaluate(`!document.getElementById("signed-out").hidden`);
      // For whoever reads the log of a run; times are from waking.
      console.info(
        `${browser}, signed in through Dex, what the page recorded:\n${record
          .map(
            ({ at, ...entry }) => `${String(at - wokeAt).padStart(8)} ms ${JSON.stringify(entry)}`,
          )
          .join("\n")}`,
      );
      const arrivedAfter = ({ name, at }: { name: string; at: number }) =>
        (record.find((e) => e.type === "add" && e.text === `namespace ${name}`)?.at ?? Number.NaN) -
        at;
      return {
        record,
        signedOut,
        signedInAt,
        sleptAt: wokeAt - sleptMs,
        wokeAt,
        firstArrivedAfterMs: arrivedAfter(first),
        secondArrivedAfterMs: arrivedAfter(second),
      };
    } finally {
      await driver.quit();
    }
  }

  /** What holds in both browsers: the session outlives the token, and no change is missed. */
  function expectRenewed(r: Awaited<ReturnType<typeof signedInSleep>>) {
    expect(r.wokeAt - r.signedInAt).toBeGreaterThan(lifetime * 1000);
    // Still signed in: the demo never asked to sign in again.
    expect(r.signedOut).toBe(false);
    expect(r.record.filter((e) => e.type === "signed-out")).toEqual([]);
    // The token was renewed once, by the first request after waking; the
    // informers' requests share the renewal.
    const tokens = r.record.filter((e) => e.type === "token");
    expect(tokens).toHaveLength(1);
    // The page's timer may notice the wake a moment after a retry that was
    // due does, and the times come from two of the page's clocks.
    expect(at(tokens, 0)).toBeGreaterThan(r.wokeAt - 1000);
    expect(at(tokens, 0)).toBeLessThan(r.wokeAt + 2000);
    // The expired token never reached the API server.
    const errors = r.record.filter((e) => e.type === "error");
    expect(errors.filter((e) => /401|unauthori[sz]ed/i.test(e.text ?? ""))).toEqual([]);
    // Changes made after waking arrive, also after the watches were replaced.
    expect(r.firstArrivedAfterMs, "the namespace made after waking").toBeLessThan(3000);
    expect(r.secondArrivedAfterMs, "the namespace made 15 s after waking").toBeLessThan(3000);
    return errors;
  }

  it("in Chromium: the watches fail as the machine goes to sleep, and come back with a renewed token", {
    timeout: 20 * 60_000,
  }, async () => {
    const r = await signedInSleep("chromium");
    // The watches are open again within five seconds of waking: no error.
    expect(expectRenewed(r)).toEqual([]);
  });

  it("in Firefox: the watches outlive the sleep, and come back with a renewed token after Firefox fails them", {
    timeout: 20 * 60_000,
  }, async () => {
    const r = await signedInSleep("firefox");
    // Nothing fails as the machine goes to sleep; some seconds after waking
    // Firefox fails the connections (seen: about six), and the informers
    // replace them at once: no error.
    expect(expectRenewed(r)).toEqual([]);
  });
});
