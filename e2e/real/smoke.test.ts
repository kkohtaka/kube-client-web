import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RealFirefox, startFirefox } from "./firefox.ts";

/**
 * Proves that the frame works: real Firefox starts, and a tab that another
 * one covers is hidden. Nothing about the library yet.
 */

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end("<!doctype html><title>real</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

describe("real Firefox", () => {
  let browser: RealFirefox;

  beforeAll(async () => {
    browser = await startFirefox();
  });

  afterAll(async () => {
    await browser?.quit();
  });

  it("hides a tab when another one comes to the front", async () => {
    await browser.first.navigate(url);
    expect(await browser.first.evaluate("document.visibilityState")).toBe("visible");

    const second = await browser.openTab(url);
    expect(await second.evaluate("document.visibilityState")).toBe("visible");
    await expect.poll(() => browser.first.evaluate("document.visibilityState")).toBe("hidden");

    await browser.first.activate();
    await expect.poll(() => browser.first.evaluate("document.visibilityState")).toBe("visible");
    await expect.poll(() => second.evaluate("document.visibilityState")).toBe("hidden");
  });
});
