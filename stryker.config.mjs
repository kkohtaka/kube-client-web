// Mutation testing with StrykerJS (pnpm test:mutation, and the Mutation
// testing workflow). It changes the files below in small ways and runs the
// unit tests against each change; a change no test notices is reported as
// surviving. See #52.

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  // The files where a fault that no test sees costs most. They have their
  // own coverage floors in vitest.config.ts too.
  mutate: [
    "src/watch.ts",
    "src/informer.ts",
    "src/shared-informer.ts",
    "src/oidc.ts",
    "src/backoff.ts",
  ],
  testRunner: "vitest",
  // pnpm does not place the runner where StrykerJS looks for plugins by
  // itself, so it is named.
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: {
    // vitest.config.ts with the unit project only.
    configFile: "vitest.mutation.config.ts",
  },
  // StrykerJS rewrites the `extends` and `references` of this file in its
  // copy of the repository with the compiler API of the typescript package,
  // which TypeScript 7 no longer has, and stops. tsconfig.json has neither,
  // so naming a file that does not exist skips the rewrite and changes
  // nothing else: no other part of StrykerJS used here reads this option.
  tsconfigFile: "tsconfig.stryker-none.json",
  // Each change runs only the tests that ran its code.
  coverageAnalysis: "perTest",
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  // The result is a list to read, not a gate: no score fails the run.
  thresholds: { high: 80, low: 60, break: null },
};
