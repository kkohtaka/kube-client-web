import { afterEach, describe, expect, it, vi } from "vitest";
import { fakePage } from "./fake-page.ts";
import {
  ApiError,
  createClient,
  defineResource,
  isGone,
  type KubeObject,
  type ReconnectInfo,
  type ResourceClient,
  type WatchEvent,
  WatchTimeoutError,
} from "./index.ts";

interface ConfigMap extends KubeObject {
  data?: Record<string, string>;
}

const configMaps = defineResource<ConfigMap>({
  version: "v1",
  resource: "configmaps",
  namespaced: true,
});

/** One watch request as the fake server sees it. */
interface Connection {
  url: URL;
  headers: Headers;
  signal: AbortSignal;
  /** Sends each value as one line of JSON. */
  send(...events: unknown[]): void;
  sendBytes(bytes: Uint8Array): void;
  close(): void;
  fail(error: unknown): void;
}

/**
 * A `fetch` stand-in for watch requests. Each call opens a connection whose
 * body the test writes to; queue a `Response` or an `Error` in `answers` to
 * have the next call answered with it instead.
 */
function fakeServer(): {
  fetch: typeof globalThis.fetch;
  connections: Connection[];
  answers: (Response | Error)[];
  /** Resolves once the connection with this index has been opened. */
  connection(index: number): Promise<Connection>;
} {
  const connections: Connection[] = [];
  const answers: (Response | Error)[] = [];
  const waiters: (() => void)[] = [];
  const encoder = new TextEncoder();

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const signal = init?.signal ?? new AbortController().signal;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    // A real fetch fails the body when its signal aborts.
    signal.addEventListener("abort", () => {
      try {
        controller.error(signal.reason);
      } catch {
        // Already closed.
      }
    });
    connections.push({
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      signal,
      send: (...events) => {
        for (const event of events) {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        }
      },
      sendBytes: (bytes) => controller.enqueue(bytes),
      close: () => controller.close(),
      fail: (error) => controller.error(error),
    });
    for (const wake of waiters.splice(0)) {
      wake();
    }

    const answer = answers.shift();
    if (answer instanceof Error) {
      throw answer;
    }
    return answer ?? new Response(body, { status: 200 });
  };

  async function connection(index: number): Promise<Connection> {
    while (connections.length <= index) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    return connections[index] as Connection;
  }

  return { fetch, connections, answers, connection };
}

function setup(): { server: ReturnType<typeof fakeServer>; resource: ResourceClient<ConfigMap> } {
  const server = fakeServer();
  const resource = createClient({
    baseUrl: "https://k8s.example.test",
    token: "abc",
    fetch: server.fetch,
  }).resource(configMaps);
  return { server, resource };
}

function added(name: string, resourceVersion: string): WatchEvent<ConfigMap> {
  return { type: "ADDED", object: { metadata: { name, resourceVersion } } };
}

function bookmark(resourceVersion: string): WatchEvent<ConfigMap> {
  return { type: "BOOKMARK", object: { metadata: { resourceVersion } } };
}

function status(code: number, reason: string, extra: object = {}): Response {
  return new Response(
    JSON.stringify({ kind: "Status", status: "Failure", code, reason, message: reason, ...extra }),
    { status: code },
  );
}

async function take<T>(events: AsyncGenerator<T>, count: number): Promise<T[]> {
  const taken: T[] = [];
  while (taken.length < count) {
    const next = await events.next();
    if (next.done) {
      break;
    }
    taken.push(next.value);
  }
  return taken;
}

/** Fails if the promise is still pending, instead of hanging the test. */
function settled<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("still pending")), 1000)),
  ]);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("watch", () => {
  it("requests a watch of the collection with bookmarks enabled", async () => {
    const { server, resource } = setup();
    const events = resource.watch({
      namespace: "default",
      resourceVersion: "10",
      labelSelector: "app=web",
      fieldSelector: "metadata.name=a",
      timeoutSeconds: 300,
      idleTimeoutMs: 60_000,
    });
    const first = events.next();
    const connection = await server.connection(0);
    connection.close();
    await first;

    expect(connection.url.pathname).toBe("/api/v1/namespaces/default/configmaps");
    expect(Object.fromEntries(connection.url.searchParams)).toEqual({
      watch: "true",
      allowWatchBookmarks: "true",
      resourceVersion: "10",
      labelSelector: "app=web",
      fieldSelector: "metadata.name=a",
      timeoutSeconds: "300",
    });
    expect(connection.headers.get("Authorization")).toBe("Bearer abc");
  });

  it("watches all namespaces when none is given, and can turn bookmarks off", async () => {
    const { server, resource } = setup();
    const first = resource.watch({ allowWatchBookmarks: false }).next();
    const connection = await server.connection(0);
    connection.close();
    await first;

    expect(connection.url.pathname).toBe("/api/v1/configmaps");
    expect(connection.url.searchParams.get("allowWatchBookmarks")).toBe("false");
  });

  it("yields events as they arrive and ends when the server closes the stream", async () => {
    const { server, resource } = setup();
    const events = resource.watch();
    const first = events.next();
    const connection = await server.connection(0);

    connection.send(added("a", "1"));
    expect((await first).value).toEqual(added("a", "1"));

    connection.send(
      { type: "MODIFIED", object: { metadata: { name: "a", resourceVersion: "2" } } },
      bookmark("3"),
    );
    connection.close();
    expect(await take(events, 5)).toEqual([
      { type: "MODIFIED", object: { metadata: { name: "a", resourceVersion: "2" } } },
      bookmark("3"),
    ]);
  });

  it("reassembles events that are split across chunks, even inside a character", async () => {
    const { server, resource } = setup();
    const events = resource.watch();
    const first = events.next();
    const connection = await server.connection(0);

    const one = { type: "ADDED", object: { metadata: { name: "a" }, data: { text: "日本語" } } };
    const bytes = new TextEncoder().encode(
      `${JSON.stringify(one)}\n${JSON.stringify(added("b", "2"))}\n`,
    );
    const cut = bytes.indexOf(0xe6) + 1; // inside the first multi-byte character
    connection.sendBytes(bytes.slice(0, cut));
    connection.sendBytes(bytes.slice(cut, cut + 20));
    connection.sendBytes(bytes.slice(cut + 20));
    connection.close();

    expect([(await first).value, ...(await take(events, 5))]).toEqual([one, added("b", "2")]);
  });

  it("accepts a last event without a trailing newline", async () => {
    const { server, resource } = setup();
    const events = resource.watch();
    const first = events.next();
    const connection = await server.connection(0);
    connection.sendBytes(new TextEncoder().encode(JSON.stringify(added("a", "1"))));
    connection.close();

    expect((await first).value).toEqual(added("a", "1"));
    expect((await events.next()).done).toBe(true);
  });

  it("throws an ApiError for an ERROR event, such as an expired resource version", async () => {
    const { server, resource } = setup();
    const first = resource.watch({ resourceVersion: "1" }).next();
    const connection = await server.connection(0);
    connection.send({
      type: "ERROR",
      object: { kind: "Status", code: 410, reason: "Expired", message: "too old" },
    });

    const error = await first.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(isGone(error)).toBe(true);
    expect((error as ApiError).reason).toBe("Expired");
    expect((error as ApiError).message).toBe("too old");
    expect(connection.signal.aborted).toBe(true);
  });

  it("throws an ApiError when the request itself is refused", async () => {
    const { server, resource } = setup();
    server.answers.push(status(403, "Forbidden"));
    await expect(resource.watch().next()).rejects.toMatchObject({ status: 403 });
  });

  it("rejects with the abort reason when the signal aborts", async () => {
    const { server, resource } = setup();
    const abort = new AbortController();
    const first = resource.watch({ signal: abort.signal }).next();
    await server.connection(0);

    const reason = new Error("stop");
    abort.abort(reason);
    await expect(settled(first)).rejects.toBe(reason);
  });

  it("cancels the request when the consumer stops iterating", async () => {
    const { server, resource } = setup();
    const events = resource.watch();
    const first = events.next();
    const connection = await server.connection(0);
    connection.send(added("a", "1"));
    await first;

    await events.return();
    expect(connection.signal.aborted).toBe(true);
  });

  it("gives up when nothing arrives within the idle timeout", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const events = resource.watch({ idleTimeoutMs: 1000 });
    const first = events.next();
    const connection = await server.connection(0);

    // Each event restarts the timer.
    await vi.advanceTimersByTimeAsync(900);
    connection.send(added("a", "1"));
    await first;
    const second = events.next().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(900);
    expect(connection.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    const error = await second;
    expect(error).toBeInstanceOf(WatchTimeoutError);
    expect(error).toMatchObject({
      name: "WatchTimeoutError",
      message: "the watch received nothing for 1000 ms",
    });
    expect(connection.signal.aborted).toBe(true);
  });

  it("does not count the time the consumer takes as idle", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const events = resource.watch({ idleTimeoutMs: 1000 });
    const first = events.next();
    const connection = await server.connection(0);
    connection.send(added("a", "1"), added("b", "2"));
    await first;

    await vi.advanceTimersByTimeAsync(5000);
    expect((await events.next()).value).toEqual(added("b", "2"));
  });

  it("skips lines that hold only whitespace", async () => {
    const { server, resource } = setup();
    const events = resource.watch();
    const first = events.next();
    const connection = await server.connection(0);
    connection.sendBytes(new TextEncoder().encode(" \n\t\r\n"));
    connection.send(added("a", "1"));
    connection.close();

    expect([(await first).value, ...(await take(events, 5))]).toEqual([added("a", "1")]);
  });

  it("throws when a response has no body", async () => {
    const { server, resource } = setup();
    server.answers.push(new Response(null, { status: 200 }));
    await expect(resource.watch().next()).rejects.toThrow("the watch response has no body");
  });

  it("throws an ApiError with status 500 for an ERROR event without a Status", async () => {
    const { server, resource } = setup();
    const first = resource.watch().next();
    (await server.connection(0)).send({ type: "ERROR" });

    const error = await first.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 500, message: "the watch ended with an error" });
  });

  it("rejects with the abort reason of a signal that was aborted before it started", async () => {
    const { server, resource } = setup();
    const reason = new Error("stop");
    // The fake server cannot fail a request whose signal is already aborted,
    // so only the watch itself can end this.
    const first = resource.watch({ signal: AbortSignal.abort(reason) }).next();
    await expect(settled(first)).rejects.toBe(reason);
    expect(server.connections).toHaveLength(1);
  });

  it("rejects with the abort reason when the fetch fails the body with an error of its own", async () => {
    // As WebKit does: the body fails with its own error, not the abort reason.
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify(added("a", "1"))}\n`));
          init?.signal?.addEventListener("abort", () =>
            controller.error(new TypeError("Load failed")),
          );
        },
      });
      return new Response(body, { status: 200 });
    };
    const resource = createClient({ baseUrl: "https://k8s.example.test", fetch }).resource(
      configMaps,
    );
    const abort = new AbortController();
    const events = resource.watch({ signal: abort.signal });
    expect((await events.next()).value).toEqual(added("a", "1"));

    // Aborted while the consumer holds the event, not while the watch waits:
    // the next read and the watch's own abort promise have then both failed
    // already, and waitFor races the read first, so the body's own error is
    // what reaches the catch in watchOnce, which has to turn it into the
    // reason. Were the abort promise raced first, this would pass without it.
    const reason = new Error("stop");
    abort.abort(reason);
    await expect(settled(events.next())).rejects.toBe(reason);
  });
});

describe("watchWithReconnect", () => {
  const backoff = { initialDelayMs: 100, maxDelayMs: 400, jitter: 0 };

  it("resumes from the last version seen, including bookmarks", async () => {
    const { server, resource } = setup();
    const events = resource.watchWithReconnect({ namespace: "default", resourceVersion: "5" });
    const pending = take(events, 3);

    const first = await server.connection(0);
    expect(first.url.searchParams.get("resourceVersion")).toBe("5");
    first.send(added("a", "6"), bookmark("9"));
    first.close();

    // The server closed a working connection, so there is no delay.
    const second = await server.connection(1);
    expect(second.url.pathname).toBe("/api/v1/namespaces/default/configmaps");
    expect(second.url.searchParams.get("resourceVersion")).toBe("9");
    second.send(added("b", "10"));

    expect(await pending).toEqual([added("a", "6"), bookmark("9"), added("b", "10")]);
    await events.return();
    expect(second.signal.aborted).toBe(true);
  });

  it("waits longer after each consecutive failure, up to the maximum", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const delays: number[] = [];
    const events = resource.watchWithReconnect({
      backoff,
      onReconnect: (info) => delays.push(info.delayMs),
    });
    const first = events.next();

    for (let attempt = 0; attempt < 4; attempt++) {
      (await server.connection(attempt)).fail(new TypeError("network error"));
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(delays).toEqual([100, 200, 400, 400]);

    // An event resets the delay.
    const working = await server.connection(4);
    working.send(added("a", "1"));
    await first;
    const second = events.next();
    working.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(100);
    expect(delays).toEqual([100, 200, 400, 400, 100]);

    (await server.connection(5)).send(added("b", "2"));
    expect((await second).value).toEqual(added("b", "2"));
    await events.return();
  });

  it("does not connect again before the delay has passed", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    server.answers.push(new TypeError("Failed to fetch"));
    const events = resource.watchWithReconnect({ backoff });
    const first = events.next();
    await server.connection(0);

    await vi.advanceTimersByTimeAsync(99);
    expect(server.connections).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.connections).toHaveLength(2);

    (server.connections[1] as Connection).send(added("a", "1"));
    await first;
    await events.return();
  });

  it("backs off when the server keeps closing the stream without sending anything", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const infos: ReconnectInfo[] = [];
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      backoff,
      onReconnect: (info) => infos.push(info),
    });
    const first = events.next();
    (await server.connection(0)).close();
    await vi.advanceTimersByTimeAsync(100);
    (await server.connection(1)).send(added("a", "6"));
    await first;

    expect(infos).toEqual([{ error: undefined, delayMs: 100, resourceVersion: "5" }]);
    await events.return();
  });

  it("reconnects after an idle timeout", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const errors: unknown[] = [];
    const events = resource.watchWithReconnect({
      idleTimeoutMs: 1000,
      backoff,
      onReconnect: (info) => errors.push(info.error),
    });
    const first = events.next();
    await server.connection(0);
    await vi.advanceTimersByTimeAsync(1100);

    (await server.connection(1)).send(added("a", "1"));
    expect((await first).value).toEqual(added("a", "1"));
    expect(errors).toEqual([expect.any(WatchTimeoutError)]);
    await events.return();
  });

  it("replaces the connection when the page comes back from the background", async () => {
    const page = fakePage();
    const { server, resource } = setup();
    const infos: ReconnectInfo[] = [];
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      backoff,
      reconnectAfterHiddenMs: 0,
      onReconnect: (info) => infos.push(info),
    });
    const next = events.next();
    const first = await server.connection(0);
    first.send(added("a", "6"));
    expect((await next).value).toEqual(added("a", "6"));

    const pending = events.next();
    page.hide();
    expect(first.signal.aborted).toBe(false);
    page.show();
    expect(first.signal.aborted).toBe(true);

    // Not a failure: no delay, and nothing to report but the reconnection.
    const second = await server.connection(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("6");
    second.send(added("b", "7"));
    expect((await pending).value).toEqual(added("b", "7"));
    expect(infos).toEqual([{ error: undefined, delayMs: 0, resourceVersion: "6" }]);

    await events.return();
    expect(page.listeners).toBe(0);
  });

  it("tries again at once when the page comes back while it waits after a failure", async () => {
    vi.useFakeTimers();
    const page = fakePage();
    const { server, resource } = setup();
    server.answers.push(new TypeError("Failed to fetch"));
    const events = resource.watchWithReconnect({
      backoff: { initialDelayMs: 60_000, jitter: 0 },
      reconnectAfterHiddenMs: 1000,
    });
    const first = events.next();
    await server.connection(0);
    await vi.advanceTimersByTimeAsync(100);

    page.hide();
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.connections).toHaveLength(1);
    page.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.connections).toHaveLength(2);

    (server.connections[1] as Connection).send(added("a", "1"));
    expect((await first).value).toEqual(added("a", "1"));
    await events.return();
  });

  it("keeps its connection when the page was hidden only briefly, or when told to", async () => {
    vi.useFakeTimers();
    const page = fakePage();
    const { server, resource } = setup();
    const brief = resource.watchWithReconnect({ backoff });
    const off = resource.watchWithReconnect({
      backoff,
      reconnectAfterHiddenMs: Number.POSITIVE_INFINITY,
    });
    const pending = [brief.next(), off.next()];
    await server.connection(1);

    // The default is ten seconds.
    page.hide();
    await vi.advanceTimersByTimeAsync(9999);
    page.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.connections).toHaveLength(2);

    page.hide();
    await vi.advanceTimersByTimeAsync(10_000);
    page.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.connections).toHaveLength(3);
    expect(server.connections.map((connection) => connection.signal.aborted)).toEqual([
      true,
      false,
      false,
    ]);

    (server.connections[2] as Connection).send(added("a", "1"));
    (server.connections[1] as Connection).send(added("a", "1"));
    await Promise.all(pending);
    await brief.return();
    await off.return();
  });

  it("ends with the reason it was aborted with, also right after the page came back", async () => {
    const page = fakePage();
    const { server, resource } = setup();
    const stop = new AbortController();
    const events = resource.watchWithReconnect({
      backoff,
      reconnectAfterHiddenMs: 0,
      signal: stop.signal,
    });
    const first = events.next();
    await server.connection(0);

    page.hide();
    page.show();
    stop.abort(new Error("enough"));
    await expect(settled(first)).rejects.toThrow("enough");
    expect(page.listeners).toBe(0);
  });

  it("ends with the reason it was aborted with when the page came back while it waited", async () => {
    const page = fakePage();
    const { server, resource } = setup();
    server.answers.push(new TypeError("Failed to fetch"));
    const stop = new AbortController();
    const events = resource.watchWithReconnect({
      backoff: { initialDelayMs: 60_000, jitter: 0 },
      reconnectAfterHiddenMs: 0,
      signal: stop.signal,
    });
    const first = events.next();
    await server.connection(0);
    await new Promise((resolve) => setTimeout(resolve, 0));

    page.hide();
    page.show();
    stop.abort(new Error("enough"));
    await expect(settled(first)).rejects.toThrow("enough");
    expect(server.connections).toHaveLength(1);
  });

  it("retries server errors and honors the delay a throttling server asks for", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    server.answers.push(
      status(503, "ServiceUnavailable"),
      status(429, "TooManyRequests", { details: { retryAfterSeconds: 2 } }),
    );
    const delays: number[] = [];
    const events = resource.watchWithReconnect({
      backoff,
      onReconnect: (info) => delays.push(info.delayMs),
    });
    const first = events.next();
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(2000);

    (await server.connection(2)).send(added("a", "1"));
    await first;
    expect(delays).toEqual([100, 2000]);
    await events.return();
  });

  it("retries an ERROR event without a Status as a server error", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const reconnects: ReconnectInfo[] = [];
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      backoff,
      onReconnect: (info) => reconnects.push(info),
    });
    const first = events.next();
    (await server.connection(0)).send({ type: "ERROR" });
    await vi.advanceTimersByTimeAsync(100);

    const next = await server.connection(1);
    expect(next.url.searchParams.get("resourceVersion")).toBe("5");
    expect(reconnects).toHaveLength(1);
    expect(reconnects[0]?.error).toMatchObject({ status: 500 });
    expect(reconnects[0]?.delayMs).toBe(100);
    next.send(added("a", "6"));
    await first;
    await events.return();
  });

  it("yields an event without metadata and keeps the version it had", async () => {
    const { server, resource } = setup();
    const errors: unknown[] = [];
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      backoff,
      onReconnect: ({ error }) => errors.push(error),
    });
    const first = events.next();
    const connection = await server.connection(0);
    connection.send({ type: "ADDED", object: { data: { a: "b" } } });
    expect((await first).value).toEqual({ type: "ADDED", object: { data: { a: "b" } } });

    const second = events.next();
    connection.close();
    const next = await server.connection(1);
    expect(next.url.searchParams.get("resourceVersion")).toBe("5");
    expect(errors).toEqual([undefined]);
    next.send(added("c", "6"));
    await second;
    await events.return();
  });

  it("throws when the resource version has expired, without reconnecting", async () => {
    const { server, resource } = setup();
    const events = resource.watchWithReconnect({ resourceVersion: "5", backoff });
    const pending = take(events, 2).catch((e: unknown) => e);
    const connection = await server.connection(0);
    connection.send(added("a", "6"), {
      type: "ERROR",
      object: { kind: "Status", code: 410, reason: "Expired" },
    });

    expect(isGone(await pending)).toBe(true);
    expect(server.connections).toHaveLength(1);
  });

  it("throws answers that retrying cannot change", async () => {
    const { server, resource } = setup();
    server.answers.push(status(403, "Forbidden"));
    await expect(resource.watchWithReconnect({ backoff }).next()).rejects.toMatchObject({
      status: 403,
    });
    expect(server.connections).toHaveLength(1);
  });

  it("stops with the abort reason while connected", async () => {
    const { server, resource } = setup();
    const abort = new AbortController();
    const onReconnect = vi.fn();
    const first = resource
      .watchWithReconnect({ signal: abort.signal, backoff, onReconnect })
      .next();
    await server.connection(0);

    const reason = new Error("stop");
    abort.abort(reason);
    await expect(settled(first)).rejects.toBe(reason);
    expect(server.connections).toHaveLength(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it("stops with the abort reason while waiting to reconnect", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    server.answers.push(new TypeError("Failed to fetch"));
    const abort = new AbortController();
    const first = resource
      .watchWithReconnect({ signal: abort.signal, backoff })
      .next()
      .catch((e: unknown) => e);
    await server.connection(0);
    await vi.advanceTimersByTimeAsync(50);

    const reason = new Error("stop");
    abort.abort(reason);
    expect(await first).toBe(reason);
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.connections).toHaveLength(1);
  });
});

describe("a connection the server should have ended", () => {
  it("is given up once it is overdue", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const events = resource.watch({ timeoutSeconds: 10 });
    const first = events.next();
    const connection = await server.connection(0);
    connection.send(added("a", "1"));
    await first;

    // Events do not push the moment the server is due to end the watch.
    const second = events.next().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(connection.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await second;
    expect(error).toBeInstanceOf(WatchTimeoutError);
    expect(error).toMatchObject({ message: "the server did not end the watch when it was due" });
    expect(connection.signal.aborted).toBe(true);
  });

  it("waits as long past the timeout as closeGraceMs says", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const first = resource
      .watch({ timeoutSeconds: 10, closeGraceMs: 500 })
      .next()
      .catch((e: unknown) => e);
    await server.connection(0);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await first).toBeInstanceOf(WatchTimeoutError);
  });

  it("is read to its end first by a page that did not run when it became overdue", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const events = resource.watch({ timeoutSeconds: 10 });
    const first = events.next();
    const connection = await server.connection(0);
    connection.send(added("a", "1"));
    await first;

    // The page stops running for ten minutes: the clock goes on, the timers
    // do not. When it runs again, the timer for the deadline fires late.
    const second = events.next();
    vi.setSystemTime(Date.now() + 600_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(connection.signal.aborted).toBe(false);

    // What the server sent meanwhile, and its end of the watch, arrive now.
    connection.send(added("b", "2"));
    expect((await second).value).toEqual(added("b", "2"));
    const third = events.next();
    await vi.advanceTimersByTimeAsync(1000);
    connection.close();
    expect((await third).done).toBe(true);
  });

  it("is given up by a page that did not run, if nothing ends it then either", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const first = resource
      .watch({ timeoutSeconds: 10 })
      .next()
      .catch((e: unknown) => e);
    const connection = await server.connection(0);

    // Let the watch get as far as waiting for the server.
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 600_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(connection.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connection.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBeInstanceOf(WatchTimeoutError);
    expect(connection.signal.aborted).toBe(true);
  });

  it("is not reported by an informer whose page did not run", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const errors: unknown[] = [];
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      timeoutSeconds: 10,
      onReconnect: ({ error }) => errors.push(error),
    });
    const first = events.next();
    const connection = await server.connection(0);

    // Let the watch get as far as waiting for the server.
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 600_000);
    await vi.advanceTimersByTimeAsync(40_000);
    connection.send(added("a", "6"));
    expect((await first).value).toEqual(added("a", "6"));
    const second = events.next();
    connection.close();
    await vi.advanceTimersByTimeAsync(0);

    // The server ended the watch, as it does: no failure, and the next one
    // starts where this one ended.
    const next = await server.connection(1);
    expect(next.url.searchParams.get("resourceVersion")).toBe("6");
    expect(errors).toEqual([undefined]);
    next.send(added("b", "7"));
    await second;
    await events.return();
  });

  it("is replaced by a new one when reconnecting", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    const events = resource.watchWithReconnect({
      resourceVersion: "5",
      timeoutSeconds: 10,
      backoff: { initialDelayMs: 100, jitter: 0 },
    });
    const first = events.next();
    await server.connection(0);
    await vi.advanceTimersByTimeAsync(40_100);

    const second = await server.connection(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("5");
    second.send(added("a", "6"));
    expect((await first).value).toEqual(added("a", "6"));
    await events.return();
  });
});

describe("a fetch implementation that does not react to being aborted", () => {
  /** Answers with a body that never delivers anything and ignores the signal. */
  function deafResource(): ResourceClient<ConfigMap> {
    const fetch: typeof globalThis.fetch = async () =>
      new Response(new ReadableStream<Uint8Array>(), { status: 200 });
    return createClient({ baseUrl: "https://k8s.example.test", fetch }).resource(configMaps);
  }

  it("still gives up on an overdue connection", async () => {
    vi.useFakeTimers();
    const first = deafResource()
      .watch({ timeoutSeconds: 10 })
      .next()
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await first).toBeInstanceOf(WatchTimeoutError);
  });

  it("gives a page that did not run two seconds before giving up on an idle connection", async () => {
    vi.useFakeTimers();
    const first = deafResource()
      .watch({ idleTimeoutMs: 1000 })
      .next()
      .catch((e: unknown) => e);
    let settled = false;
    void first.then(() => {
      settled = true;
    });

    // Let the watch get as far as waiting for the server.
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 600_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await first).toBeInstanceOf(WatchTimeoutError);
  });

  it("still gives up on an idle connection", async () => {
    vi.useFakeTimers();
    const first = deafResource()
      .watch({ idleTimeoutMs: 1000 })
      .next()
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toBeInstanceOf(WatchTimeoutError);
  });

  it("still stops when the caller aborts", async () => {
    const abort = new AbortController();
    const first = deafResource().watch({ signal: abort.signal }).next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reason = new Error("stop");
    abort.abort(reason);
    await expect(settled(first)).rejects.toBe(reason);
  });
});

describe("onOpen of watchWithReconnect", () => {
  const backoff = { initialDelayMs: 100, maxDelayMs: 400, jitter: 0 };

  it("is called once for each connection the server answers, before its first event", async () => {
    vi.useFakeTimers();
    const { server, resource } = setup();
    server.answers.push(status(503, "ServiceUnavailable"), new TypeError("Failed to fetch"));
    const seen: string[] = [];
    const events = resource.watchWithReconnect({
      backoff,
      onOpen: () => seen.push("open"),
      onReconnect: ({ error }) => seen.push(`reconnect ${error === undefined ? "" : "error"}`),
    });
    const first = events.next();
    await vi.advanceTimersByTimeAsync(299);
    // Neither the refused request nor the failed one opened a connection.
    expect(seen).toEqual(["reconnect error", "reconnect error"]);

    await vi.advanceTimersByTimeAsync(1);
    const third = await server.connection(2);
    expect(seen).toEqual(["reconnect error", "reconnect error", "open"]);
    third.send(added("a", "1"));
    await first;
    const second = events.next();
    third.close();
    await vi.advanceTimersByTimeAsync(0);
    (await server.connection(3)).send(added("b", "2"));
    await second;
    expect(seen).toEqual(["reconnect error", "reconnect error", "open", "reconnect ", "open"]);
    await events.return();
  });

  it("ends the watch with what it throws, without reconnecting", async () => {
    const { server, resource } = setup();
    const bug = new Error("bug");
    const onReconnect = vi.fn();
    const events = resource.watchWithReconnect({
      backoff,
      onReconnect,
      onOpen: () => {
        throw bug;
      },
    });
    await expect(settled(events.next())).rejects.toBe(bug);
    expect(server.connections).toHaveLength(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });
});

describe("confirming the open of a watch whose answer is slow", () => {
  const backoff = { initialDelayMs: 100, maxDelayMs: 400, jitter: 0 };

  /** One request whose answer the test decides. */
  interface Pending {
    url: URL;
    signal: AbortSignal;
    answer(response: Response): void;
    fail(error: unknown): void;
  }

  /**
   * A `fetch` that answers nothing by itself, as Firefox does for a quiet
   * watch: each request waits until the test answers it, or fails once its
   * signal aborts.
   */
  function slowServer(): { watches: Pending[]; confirmations: Pending[]; fetch: typeof fetch } {
    const watches: Pending[] = [];
    const confirmations: Pending[] = [];
    const fetch: typeof globalThis.fetch = (input, init) =>
      new Promise<Response>((resolve, reject) => {
        const url = new URL(String(input));
        const signal = init?.signal ?? new AbortController().signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        const pending = { url, signal, answer: resolve, fail: reject };
        (url.searchParams.get("watch") === "true" ? watches : confirmations).push(pending);
      });
    return { watches, confirmations, fetch };
  }

  function slowSetup(): ReturnType<typeof slowServer> & { resource: ResourceClient<ConfigMap> } {
    const server = slowServer();
    const resource = createClient({
      baseUrl: "https://k8s.example.test",
      token: "abc",
      fetch: server.fetch,
    }).resource(configMaps);
    return { ...server, resource };
  }

  /** A watch body that stays open until the test closes it. */
  function stream(): { response: Response; send(event: unknown): void } {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    return {
      response: new Response(body, { status: 200 }),
      send: (event) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`)),
    };
  }

  it("asks for one object of the collection after a second, and its answer opens the connection once", async () => {
    vi.useFakeTimers();
    const { watches, confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const events = resource.watchWithReconnect({
      namespace: "default",
      labelSelector: "app=web",
      resourceVersion: "5",
      backoff,
      onOpen,
    });
    const first = events.next();
    await vi.advanceTimersByTimeAsync(999);
    expect(watches).toHaveLength(1);
    expect(confirmations).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(confirmations).toHaveLength(1);
    const confirmation = confirmations[0] as Pending;
    expect(confirmation.url.pathname).toBe("/api/v1/namespaces/default/configmaps");
    expect([...confirmation.url.searchParams]).toEqual([["limit", "1"]]);
    expect(onOpen).not.toHaveBeenCalled();

    confirmation.answer(new Response('{"kind":"ConfigMapList","items":[]}', { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // Its body is not read.
    expect(confirmation.signal.aborted).toBe(true);

    // The watch's own answer comes later and opens nothing more.
    const watch = stream();
    (watches[0] as Pending).answer(watch.response);
    watch.send(bookmark("6"));
    await first;
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(confirmations).toHaveLength(1);
    await events.return();
  });

  it("takes a refusal of the confirmation for an answer", async () => {
    vi.useFakeTimers();
    const { confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const abort = new AbortController();
    const events = resource.watchWithReconnect({ backoff, onOpen, signal: abort.signal });
    void events.next().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    (confirmations[0] as Pending).answer(status(403, "Forbidden"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpen).toHaveBeenCalledTimes(1);
    abort.abort();
  });

  it("leaves the open to the watch's own answer when the confirmation gets none", async () => {
    vi.useFakeTimers();
    const { watches, confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const events = resource.watchWithReconnect({ backoff, onOpen });
    const first = events.next();
    await vi.advanceTimersByTimeAsync(1000);
    (confirmations[0] as Pending).fail(new TypeError("Failed to fetch"));
    // Time alone opens nothing, and no second confirmation is sent.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onOpen).not.toHaveBeenCalled();
    expect(confirmations).toHaveLength(1);

    const watch = stream();
    (watches[0] as Pending).answer(watch.response);
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpen).toHaveBeenCalledTimes(1);
    watch.send(bookmark("6"));
    await first;
    await events.return();
  });

  it("does not open a connection whose watch request failed first", async () => {
    vi.useFakeTimers();
    const { watches, confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const onReconnect = vi.fn();
    const abort = new AbortController();
    const events = resource.watchWithReconnect({
      backoff,
      onOpen,
      onReconnect,
      signal: abort.signal,
    });
    void events.next().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    const confirmation = confirmations[0] as Pending;
    // The confirmation is refused, but the refusal is still being read, as a
    // real fetch body is until its request is aborted.
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const refusal = new ReadableStream<Uint8Array>({
      start(c) {
        body = c;
      },
    });
    confirmation.signal.addEventListener("abort", () => body.error(confirmation.signal.reason));
    confirmation.answer(new Response(refusal, { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);

    (watches[0] as Pending).fail(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(confirmation.signal.aborted).toBe(true);
    // The refusal is complete only now, and is not taken.
    expect(onOpen).not.toHaveBeenCalled();
    abort.abort();
  });

  it("aborts the confirmation when the watch is stopped", async () => {
    vi.useFakeTimers();
    const { confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const abort = new AbortController();
    const events = resource.watchWithReconnect({ backoff, onOpen, signal: abort.signal });
    const first = events.next();
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    abort.abort();
    await expect(first).rejects.toBeDefined();
    expect((confirmations[0] as Pending).signal.aborted).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("sends no confirmation when the watch is stopped within the second", async () => {
    vi.useFakeTimers();
    const { confirmations, resource } = slowSetup();
    const abort = new AbortController();
    const events = resource.watchWithReconnect({ backoff, onOpen: vi.fn(), signal: abort.signal });
    const first = events.next();
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    abort.abort();
    await expect(first).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(confirmations).toHaveLength(0);
  });

  it("sends no confirmation when the watch is answered within a second", async () => {
    vi.useFakeTimers();
    const { watches, confirmations, resource } = slowSetup();
    const onOpen = vi.fn();
    const events = resource.watchWithReconnect({ backoff, onOpen });
    const first = events.next();
    await vi.advanceTimersByTimeAsync(999);
    const watch = stream();
    (watches[0] as Pending).answer(watch.response);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(confirmations).toHaveLength(0);
    watch.send(bookmark("6"));
    await first;
    await events.return();
  });

  it("sends no confirmation without onOpen", async () => {
    vi.useFakeTimers();
    const { confirmations, resource } = slowSetup();
    const abort = new AbortController();
    const events = resource.watchWithReconnect({ backoff, signal: abort.signal });
    void events.next().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(confirmations).toHaveLength(0);
    abort.abort();
  });

  it("ends the watch with what onOpen throws when the confirmation is answered", async () => {
    vi.useFakeTimers();
    const { watches, confirmations, resource } = slowSetup();
    const bug = new Error("bug");
    const onReconnect = vi.fn();
    const events = resource.watchWithReconnect({
      backoff,
      onReconnect,
      onOpen: () => {
        throw bug;
      },
    });
    const first = events.next();
    first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    (confirmations[0] as Pending).answer(new Response("{}", { status: 200 }));
    await expect(first).rejects.toBe(bug);
    expect((watches[0] as Pending).signal.aborted).toBe(true);
    expect(watches).toHaveLength(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });
});
