import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { commands } from "./e2e/commands.ts";

const browsers = ["chromium", "firefox", "webkit"] as const;

function browser(...names: (typeof browsers)[number][]) {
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
      // Tests that break the cluster on purpose. They would disturb the other
      // tests and each other, so each browser gets a project of its own and
      // the test:e2e:faults script runs them one after the other.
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
