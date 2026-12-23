import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { Builder, type Session, type WebDriver } from "selenium-webdriver";
import browsingContext from "selenium-webdriver/bidi/browsingContext.js";
import scriptManager from "selenium-webdriver/bidi/scriptManager.js";
import firefox from "selenium-webdriver/firefox.js";

/**
 * Real Firefox, driven through geckodriver over WebDriver BiDi. Unlike
 * Playwright's build, it puts a tab that is not in front in the background,
 * so what a page sees there is what users get.
 *
 * Firefox and geckodriver are taken from the machine, never downloaded:
 * geckodriver from $GECKODRIVER or the PATH, Firefox from $FIREFOX_BIN or
 * wherever geckodriver finds it. $HEADED=1 shows the window.
 */
export interface RealFirefox {
  driver: WebDriver;
  /** The tab the session started with. */
  first: Tab;
  /** Opens a tab and brings it to the front; the others go to the background. */
  openTab(url: string): Promise<Tab>;
  quit(): Promise<void>;
}

export interface Tab {
  /** The tab's browsing context id in WebDriver BiDi. */
  id: string;
  navigate(url: string): Promise<void>;
  /** Brings the tab to the front. */
  activate(): Promise<void>;
  /**
   * Evaluates an expression in the page and returns its value, awaited if it
   * is a promise. It works on a tab in the background without bringing it to
   * the front, which switching to it with classic WebDriver would do.
   *
   * Strings, numbers and booleans come back as they are; objects come back in
   * WebDriver BiDi's serialized form, so return JSON.stringify(...) instead.
   */
  evaluate(expression: string): Promise<unknown>;
}

function geckodriver(): string {
  const path = process.env.GECKODRIVER;
  if (path) {
    return path;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, "geckodriver");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  // Without a path, selenium-webdriver would download a driver of its own.
  throw new Error("geckodriver not found: put it on the PATH or set GECKODRIVER");
}

export async function startFirefox({
  acceptInsecureCerts = false,
}: {
  acceptInsecureCerts?: boolean;
} = {}): Promise<RealFirefox> {
  const options = new firefox.Options();
  options.enableBidi();
  // For pages whose certificate the browser does not trust, such as Dex's
  // sign-in page in the e2e cluster.
  if (acceptInsecureCerts) {
    options.setAcceptInsecureCerts(true);
  }
  if (process.env.FIREFOX_BIN) {
    options.setBinary(process.env.FIREFOX_BIN);
  }
  if (process.env.HEADED !== "1") {
    options.addArguments("-headless");
  }
  const driver = await new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(options)
    .setFirefoxService(new firefox.ServiceBuilder(geckodriver()))
    .build();
  try {
    // @types/selenium-webdriver says it takes a Session; it takes the driver,
    // whose capabilities and BiDi connection it uses.
    const scripts = await scriptManager(
      await driver.getWindowHandle(),
      driver as unknown as Session,
    );

    async function tab(id: string): Promise<Tab> {
      const context = await browsingContext(driver, { browsingContextId: id });
      return {
        id,
        async navigate(url) {
          await context.navigate(url, "complete");
        },
        activate: () => context.activate(),
        async evaluate(expression) {
          let result: Awaited<ReturnType<typeof scripts.evaluateFunctionInBrowsingContext>>;
          try {
            result = await scripts.evaluateFunctionInBrowsingContext(id, expression, true);
          } catch (error) {
            // A failed command (a closed tab, say) surfaces from selenium as a
            // TypeError about its response that names neither.
            throw new Error(`evaluating ${expression} in tab ${id} failed`, { cause: error });
          }
          if (result.resultType !== "success") {
            throw new Error(`evaluating ${expression} failed: ${JSON.stringify(result)}`);
          }
          return (result as { result: { value?: unknown } }).result.value;
        },
      };
    }

    return {
      driver,
      first: await tab(await driver.getWindowHandle()),
      async openTab(url) {
        const context = await browsingContext(driver, { type: "tab" });
        const id = context.id;
        if (!id) {
          throw new Error("Firefox did not report the new tab");
        }
        try {
          const opened = await tab(id);
          await opened.navigate(url);
          await opened.activate();
          return opened;
        } catch (error) {
          await context.close().catch(() => {});
          throw error;
        }
      },
      quit: () => driver.quit(),
    };
  } catch (error) {
    // The error that stopped the start matters, not one from quitting after it.
    await driver.quit().catch(() => {});
    throw error;
  }
}
