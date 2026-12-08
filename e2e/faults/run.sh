#!/usr/bin/env bash
# Runs the fault tests in each browser of the run (e2e/browsers.ts), one
# browser after the other: they break the cluster on purpose and would
# disturb each other.
set -euo pipefail

cd "$(dirname "$0")/../.."

browsers=$(node --input-type=module -e \
  'const { selectedBrowsers } = await import("./e2e/browsers.ts"); console.log(selectedBrowsers().join(" "))')
for name in ${browsers}; do
  pnpm exec vitest run --project "faults-${name}"
done
