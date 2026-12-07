import { defineConfig } from "vitest/config";
import base from "./vitest.config.ts";

// The Vitest configuration StrykerJS loads (stryker.config.mjs). Its runner
// starts every project of the configuration it is given and has no option to
// pick one, and all projects but `unit` need the kind cluster and browsers.
// So this keeps only the `unit` project of vitest.config.ts, as it is there.
const unit = base.test?.projects?.filter(
  (project) => typeof project === "object" && "test" in project && project.test?.name === "unit",
);
if (unit?.length !== 1) {
  throw new Error("vitest.config.ts has no project named unit");
}

export default defineConfig({ test: { projects: unit } });
