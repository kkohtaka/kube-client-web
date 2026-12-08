/** The browsers the browser tests run in. */
export const allBrowsers = ["chromium", "firefox", "webkit"] as const;

export type BrowserName = (typeof allBrowsers)[number];

/**
 * The browsers of this run: all of them, or those that E2E_BROWSERS names,
 * separated by commas, on a machine that lacks one. CI does not set it.
 */
export function selectedBrowsers(names = process.env.E2E_BROWSERS): BrowserName[] {
  if (!names?.trim()) {
    return [...allBrowsers];
  }
  const selected = names
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of selected) {
    if (!(allBrowsers as readonly string[]).includes(name)) {
      throw new Error(`E2E_BROWSERS names ${name}, which is not one of ${allBrowsers.join(", ")}`);
    }
  }
  return allBrowsers.filter((name) => selected.includes(name));
}
