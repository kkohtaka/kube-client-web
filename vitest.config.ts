import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { type BrowserName, selectedBrowsers } from "./e2e/browsers.ts";
import { commands } from "./e2e/commands.ts";

const browsers = selectedBrowsers();

function browser(...names: BrowserName[]) {
  return {
    enabled: true,
    headless: true,
    // kind's API server certificate is signed by a cluster-local CA that the
    // browsers do not trust.
    provider: playwright({ contextOptions: { ignoreHTTPSErrors: true } }),
    instances: names.map((name) => ({ browser: name })),
    commands,
  };
}

export default defineConfig({
  test: {
    // Measured only when a run asks for it (pnpm test:coverage). Coverage is
    // set for the whole run, not per project, and is meant for the unit
    // project: the browser projects would need a provider that works outside
    // Chromium.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/fake-page.ts",
        "src/fake-server.ts",
        // Types and re-exports only: nothing in them runs, and they would
        // show as empty rows.
        "src/index.ts",
        "src/types.ts",
      ],
      // A failing run is when the figures are wanted most.
      reportOnFailure: true,
      reporter: [
        "text",
        // Every file, fully covered or not, written to coverage/coverage.txt
        // for CI to put on the summary of a run.
        ["text", { file: "coverage.txt", skipFull: false, maxCols: 200 }],
        "json-summary",
        "lcov",
      ],
      // Floors that make pnpm test:coverage fail when coverage falls. Each
      // is the figure the unit tests reached when it was set, cut (not
      // rounded) to two decimals. Raise one by hand, in a pull request of its
      // own; autoUpdate stays off so a run never rewrites this file.
      // Lines and branches only: statements say nearly what lines say, and
      // branches is what falls when an error path loses its test.
      thresholds: {
        autoUpdate: false,
        // All of src/ together (the files below included).
        lines: 97.28,
        branches: 92.13,
        // The files where a fault that no test sees costs most (#52), each
        // with its own floor. A key that matches no file checks nothing, so
        // rename a key with its file.
        "src/watch.ts": { lines: 98, branches: 91.8 },
        "src/informer.ts": { lines: 97.93, branches: 93.02 },
        "src/shared-informer.ts": { lines: 98.61, branches: 86.11 },
        "src/oidc.ts": { lines: 93.97, branches: 89.14 },
        "src/backoff.ts": { lines: 100, branches: 100 },
      },
    },
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "e2e",
          include: ["e2e/*.test.ts"],
          globalSetup: ["e2e/global-setup.ts"],
          browser: browser(...browsers),
        },
      },
      {
        // Opens the demo page in a browser, against the kind cluster.
        test: {
          name: "demo",
          include: ["examples/demo/*.test.ts"],
          environment: "node",
          // Pods take a while to start and to go.
          testTimeout: 120_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Signs in through the cluster's OpenID Connect provider, in a browser
        // the test drives itself: signing in leaves the page, which a test
        // running inside the page would not survive.
        test: {
          name: "oidc",
          include: ["e2e/oidc/*.test.ts"],
          environment: "node",
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Real Firefox, not Playwright's build, so that a tab behind another
        // one is really in the background (#39). Driven from Node like the
        // oidc project: a test page in the background would slow down the
        // test runner too. Starting Firefox takes several seconds, and the
        // tests to come wait for a tab in the background on purpose.
        test: {
          name: "real",
          include: ["e2e/real/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      // Put the machine they run on to sleep, so they are there only inside
      // the VM that e2e/sleep/run.sh makes for them.
      ...(process.env.E2E_SLEEP_GUEST === "1"
        ? [
            {
              test: {
                name: "sleep",
                include: ["e2e/sleep/*.test.ts"],
                environment: "node",
                // A test sleeps for 20 s, and the clocks count on meanwhile;
                // those that sleep longer set their own timeout.
                testTimeout: 180_000,
                hookTimeout: 60_000,
              },
            },
          ]
        : []),
      // Tests that break the cluster on purpose. They would disturb the other
      // tests and each other, so each browser gets a project of its own and
      // the test:e2e:faults script (e2e/faults/run.sh) runs them one after the
      // other.
      ...browsers.map((name) => ({
        test: {
          name: `faults-${name}`,
          include: ["e2e/faults/*.test.ts"],
          globalSetup: ["e2e/global-setup.ts"],
          browser: browser(name),
        },
      })),
    ],
  },
});
