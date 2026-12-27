import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fakePage } from "./fake-page.ts";
import { fakeServer, type Watch } from "./fake-server.ts";
import {
  createClient,
  defineResource,
  type Informer,
  type InformerOptions,
  WatchTimeoutError,
} from "./index.ts";
import type { KubeObject } from "./types.ts";

interface ConfigMap extends KubeObject {
  data?: Record<string, string>;
}

const configMaps = defineResource<ConfigMap>({
  version: "v1",
  resource: "configmaps",
  namespaced: true,
});
const nodes = defineResource({ version: "v1", resource: "nodes", namespaced: false });

function cm(name: string, resourceVersion: string, data?: Record<string, string>): ConfigMap {
  return { metadata: { name, namespace: "default", resourceVersion }, ...(data && { data }) };
}

function list(resourceVersion: string, items: ConfigMap[], next?: string): Response {
  return new Response(
    JSON.stringify({ metadata: { resourceVersion, ...(next && { continue: next }) }, items }),
    { status: 200 },
  );
}

function status(code: number, reason: string): Response {
  return new Response(JSON.stringify({ kind: "Status", code, reason, message: reason }), {
    status: code,
  });
}

const expired = { type: "ERROR", object: { kind: "Status", code: 410, reason: "Expired" } };
const backoff = { initialDelayMs: 100, maxDelayMs: 400, jitter: 0 };

function setup(
  options: InformerOptions = {},
  token: string | (() => string) = "abc",
): {
  server: ReturnType<typeof fakeServer>;
  informer: Informer<ConfigMap>;
  /** Every event reported so far, as `[event, name, ...]`. */
  log: unknown[][];
  errors: unknown[];
} {
  const server = fakeServer();
  const informer = createClient({ baseUrl: "https://k8s.example.test", token, fetch: server.fetch })
    .resource(configMaps)
    .informer({ namespace: "default", backoff, ...options });
  const log: unknown[][] = [];
  const errors: unknown[] = [];
  informer.on("add", (object) => log.push(["add", object.metadata?.name]));
  informer.on("update", (object, previous) =>
    log.push(["update", object.metadata?.name, previous.metadata?.resourceVersion]),
  );
  informer.on("delete", (object) => log.push(["delete", object.metadata?.name]));
  informer.on("error", (error) => errors.push(error));
  running.push(informer);
  return { server, informer, log, errors };
}

/** Lets everything that is ready to run do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const running: { stop(): void }[] = [];

afterEach(() => {
  for (const informer of running.splice(0)) {
    informer.stop();
  }
  vi.useRealTimers();
});

describe("Informer", () => {
  it("fills the local copy from a list and reports every object as added", async () => {
    const { server, informer, log } = setup({ labelSelector: "app=web", fieldSelector: "a=b" });
    server.lists.push(list("10", [cm("a", "3"), cm("b", "7")]));

    expect(informer.hasSynced).toBe(false);
    await informer.start();

    expect(informer.hasSynced).toBe(true);
    expect(log).toEqual([
      ["add", "a"],
      ["add", "b"],
    ]);
    expect(informer.list()).toEqual([cm("a", "3"), cm("b", "7")]);
    expect(informer.get("a", "default")).toEqual(cm("a", "3"));
    expect(informer.get("a", "other")).toBeUndefined();
    expect(informer.get("missing", "default")).toBeUndefined();

    const request = server.listRequests[0]?.url;
    expect(request?.pathname).toBe("/api/v1/namespaces/default/configmaps");
    expect(Object.fromEntries(request?.searchParams ?? [])).toEqual({
      labelSelector: "app=web",
      fieldSelector: "a=b",
      limit: "500",
    });
  });

  it("watches from the version of the list, with the same selectors", async () => {
    const { server, informer } = setup({ labelSelector: "app=web", fieldSelector: "a=b" });
    server.lists.push(list("10", []));
    await informer.start();

    const watch = await server.watch(0);
    expect(watch.url.pathname).toBe("/api/v1/namespaces/default/configmaps");
    const query = Object.fromEntries(watch.url.searchParams);
    expect(query).toMatchObject({
      watch: "true",
      allowWatchBookmarks: "true",
      resourceVersion: "10",
      labelSelector: "app=web",
      fieldSelector: "a=b",
    });
    expect(Number(query.timeoutSeconds)).toBeGreaterThanOrEqual(300);
    expect(Number(query.timeoutSeconds)).toBeLessThanOrEqual(600);
  });

  it("follows every page of the list", async () => {
    const { server, informer } = setup({ pageSize: 2, watchTimeoutSeconds: 30 });
    server.lists.push(list("10", [cm("a", "1"), cm("b", "2")], "next"), list("10", [cm("c", "3")]));
    await informer.start();

    expect(informer.list().map((object) => object.metadata?.name)).toEqual(["a", "b", "c"]);
    expect(server.listRequests.map((request) => request.url.searchParams.get("limit"))).toEqual([
      "2",
      "2",
    ]);
    expect(server.listRequests[1]?.url.searchParams.get("continue")).toBe("next");
    const watch = await server.watch(0);
    expect(watch.url.searchParams.get("resourceVersion")).toBe("10");
    expect(watch.url.searchParams.get("timeoutSeconds")).toBe("30");
  });

  it("applies watch events to the local copy and reports them", async () => {
    const { server, informer, log } = setup();
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    log.length = 0;

    const watch = await server.watch(0);
    watch.send(
      { type: "ADDED", object: cm("b", "11") },
      { type: "MODIFIED", object: cm("a", "12", { x: "1" }) },
      { type: "BOOKMARK", object: { metadata: { resourceVersion: "13" } } },
      { type: "DELETED", object: cm("b", "14") },
      // Events for objects in an unexpected state still leave a consistent copy.
      { type: "ADDED", object: cm("a", "15") },
      { type: "MODIFIED", object: cm("c", "16") },
      { type: "DELETED", object: cm("zzz", "17") },
    );
    await settle();

    expect(log).toEqual([
      ["add", "b"],
      ["update", "a", "3"],
      ["delete", "b"],
      ["update", "a", "12"],
      ["add", "c"],
    ]);
    expect(informer.list()).toEqual([cm("a", "15"), cm("c", "16")]);
  });

  it("shows listeners the local copy as it is after the change", async () => {
    const { server, informer } = setup();
    const seen: unknown[] = [];
    informer.on("add", (object) => seen.push(informer.get(object.metadata?.name ?? "", "default")));
    informer.on("delete", () => seen.push(informer.list().length));
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    (await server.watch(0)).send({ type: "DELETED", object: cm("a", "11") });
    await settle();

    expect(seen).toEqual([cm("a", "3"), 0]);
  });

  it("lists again when the watch has expired and reports only the differences", async () => {
    const { server, informer, log, errors } = setup();
    server.lists.push(list("10", [cm("a", "3"), cm("b", "7"), cm("c", "8")]));
    await informer.start();
    log.length = 0;

    server.lists.push(list("50", [cm("a", "3"), cm("b", "40"), cm("d", "45")]));
    const first = await server.watch(0);
    first.send({ type: "MODIFIED", object: cm("c", "11") }, expired);

    const second = await server.watch(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("50");
    expect(log).toEqual([
      ["update", "c", "8"],
      ["update", "b", "7"],
      ["add", "d"],
      ["delete", "c"],
    ]);
    expect(informer.list()).toEqual([cm("a", "3"), cm("b", "40"), cm("d", "45")]);
    // An expired watch is part of normal operation.
    expect(errors).toEqual([]);
    expect(informer.hasSynced).toBe(true);
  });

  it("waits before listing again when the watch expires without having delivered anything", async () => {
    vi.useFakeTimers();
    const { server, informer } = setup();
    server.lists.push(list("10", []), list("20", []));
    await informer.start();
    (await server.watch(0)).send(expired);

    await vi.advanceTimersByTimeAsync(99);
    expect(server.listRequests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.listRequests).toHaveLength(2);
  });

  it("keeps trying when the list fails, and reports each failure", async () => {
    vi.useFakeTimers();
    const { server, informer, errors } = setup();
    server.lists.push(
      new TypeError("Failed to fetch"),
      status(503, "ServiceUnavailable"),
      list("10", [cm("a", "3")]),
    );
    let synced = false;
    const started = informer.start().then(() => {
      synced = true;
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(server.listRequests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(server.listRequests).toHaveLength(2);
    expect(synced).toBe(false);
    expect(informer.hasSynced).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(errors).toEqual([expect.any(TypeError), expect.objectContaining({ status: 503 })]);
    expect(informer.list()).toEqual([cm("a", "3")]);
  });

  it("reports watch connection failures and resumes without listing again", async () => {
    vi.useFakeTimers();
    // Slower than the five seconds an open watch that was lost gets to open again.
    const { server, informer, log, errors } = setup({
      backoff: { initialDelayMs: 6000, jitter: 0 },
    });
    server.lists.push(list("10", []));
    await informer.start();

    const first = await server.watch(0);
    first.send({ type: "ADDED", object: cm("a", "11") });
    await vi.advanceTimersByTimeAsync(0);
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(errors).toEqual([expect.any(TypeError)]);
    await vi.advanceTimersByTimeAsync(1000);

    const second = await server.watch(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("11");
    second.send({ type: "ADDED", object: cm("b", "12") });
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).toEqual([expect.any(TypeError)]);
    expect(server.listRequests).toHaveLength(1);
    expect(log).toEqual([
      ["add", "a"],
      ["add", "b"],
    ]);
  });

  it("starts over after a watch answer that reconnecting cannot change", async () => {
    vi.useFakeTimers();
    const { server, informer, errors } = setup();
    server.lists.push(list("10", []), list("20", []));
    await informer.start();
    (await server.watch(0)).send({
      type: "ERROR",
      object: { kind: "Status", code: 401, reason: "Unauthorized" },
    });
    await vi.advanceTimersByTimeAsync(100);

    const second = await server.watch(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("20");
    expect(errors).toEqual([expect.objectContaining({ status: 401 })]);
  });

  it("asks for the token again on every request", async () => {
    let issued = 0;
    const { server, informer } = setup({}, () => `token-${++issued}`);
    server.lists.push(list("10", []), list("20", []));
    await informer.start();
    const first = await server.watch(0);
    first.send({ type: "ADDED", object: cm("a", "11") });
    first.close();
    const second = await server.watch(1);

    expect(server.listRequests[0]?.headers.get("Authorization")).toBe("Bearer token-1");
    expect(first.headers.get("Authorization")).toBe("Bearer token-2");
    expect(second.headers.get("Authorization")).toBe("Bearer token-3");
  });

  it("replaces the watch when the page comes back from the background, without listing again", async () => {
    const page = fakePage();
    const { server, informer, log, errors } = setup({ reconnectAfterHiddenMs: 0 });
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    const first = await server.watch(0);
    first.send({ type: "ADDED", object: cm("b", "11") });
    await settle();

    page.hide();
    page.show();
    expect(first.signal.aborted).toBe(true);
    const second = await server.watch(1);
    expect(second.url.searchParams.get("resourceVersion")).toBe("11");
    second.send({ type: "DELETED", object: cm("a", "12") });
    await settle();

    expect(log).toEqual([
      ["add", "a"],
      ["add", "b"],
      ["delete", "a"],
    ]);
    expect(server.listRequests).toHaveLength(1);
    expect(errors).toEqual([]);

    informer.stop();
    await settle();
    expect(page.listeners).toBe(0);
  });

  it("lists again at once when the page comes back while it waits after a failure", async () => {
    vi.useFakeTimers();
    const page = fakePage();
    const { server, informer } = setup({
      backoff: { initialDelayMs: 60_000, jitter: 0 },
      reconnectAfterHiddenMs: 1000,
    });
    server.lists.push(new TypeError("Failed to fetch"), list("10", [cm("a", "3")]));
    const started = informer.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(server.listRequests).toHaveLength(1);

    page.hide();
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.listRequests).toHaveLength(1);
    page.show();
    await started;
    expect(server.listRequests).toHaveLength(2);
  });

  it("reports the state of the watch connection, and errors but a watch lost and open again at once", async () => {
    vi.useFakeTimers();
    const page = fakePage();
    const { server, informer, errors } = setup({ reconnectAfterHiddenMs: 0 });
    const states: unknown[] = [];
    informer.on("connection", (connection) => states.push(connection));
    server.lists.push(new TypeError("Failed to fetch"), list("10", []));
    expect(informer.connection).toEqual({ state: "stopped" });
    const started = informer.start();
    expect(informer.connection).toEqual({ state: "connecting", error: undefined });
    // A list that fails before any watch opened leaves it connecting.
    await vi.advanceTimersByTimeAsync(100);
    await started;

    const first = await server.watch(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "open" });
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "reconnecting", error: lost });
    await vi.advanceTimersByTimeAsync(100);
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(0);

    page.hide();
    page.show();
    await vi.advanceTimersByTimeAsync(0);
    const third = await server.watch(2);
    server.lists.push(list("20", []));
    third.send({ type: "ADDED", object: cm("a", "11") }, expired);
    await vi.advanceTimersByTimeAsync(0);
    await server.watch(3);
    await vi.advanceTimersByTimeAsync(0);
    informer.stop();

    // The watch that was lost opened again within five seconds: no error for it.
    expect(errors).toEqual([expect.any(TypeError)]);
    expect(states).toEqual([
      { state: "connecting", error: undefined },
      { state: "connecting", error: errors[0] },
      { state: "open" },
      { state: "reconnecting", error: lost },
      { state: "open" },
      { state: "reconnecting", error: undefined },
      { state: "open" },
      { state: "reconnecting", error: expect.objectContaining({ status: 410 }) },
      { state: "open" },
      { state: "stopped" },
    ]);
    expect(informer.connection).toEqual({ state: "stopped" });
  });

  it("reports nothing about the connection of a run that was stopped", async () => {
    const { server, informer } = setup();
    server.lists.push(list("10", []), list("20", []));
    await informer.start();
    const first = await server.watch(0);
    await settle();
    informer.stop();
    const states: unknown[] = [];
    informer.on("connection", (connection) => states.push(connection));
    await informer.start();
    first.fail(new TypeError("network error"));
    await settle();
    expect(states).toEqual([{ state: "connecting", error: undefined }, { state: "open" }]);
  });

  it("keeps the reason of the last failure when an attempt is replaced before it opens", async () => {
    vi.useFakeTimers();
    const page = fakePage();
    const server = fakeServer();
    let hold = false;
    const informer = createClient({
      baseUrl: "https://k8s.example.test",
      // Once held, a watch request is never answered.
      fetch: (input, init) =>
        hold && String(input).includes("watch=true")
          ? new Promise((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            })
          : server.fetch(input, init),
    })
      .resource(configMaps)
      .informer({ namespace: "default", backoff, reconnectAfterHiddenMs: 0 });
    running.push(informer);
    const states: unknown[] = [];
    informer.on("connection", (connection) => states.push(connection));
    server.lists.push(list("10", []));
    await informer.start();
    const error = new TypeError("network error");
    hold = true;
    (await server.watch(0)).fail(error);
    await vi.advanceTimersByTimeAsync(100);
    page.hide();
    page.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "reconnecting", error });
    expect(states.at(-1)).toEqual({ state: "reconnecting", error });
  });

  it("can be stopped and started again by a connection listener, which others then hear last", async () => {
    const page = fakePage();
    const { server, informer } = setup();
    const heard: string[] = [];
    let restarts = 1;
    informer.on("connection", ({ state }) => {
      if (state === "connecting" && restarts > 0) {
        informer.stop();
      } else if (state === "stopped" && restarts-- > 0) {
        void informer.start();
      }
    });
    informer.on("connection", ({ state }) => heard.push(state));
    server.lists.push(list("10", []), list("10", []));
    void informer.start();
    await settle();
    expect(heard).toEqual(["connecting", "open"]);
    expect(informer.connection).toEqual({ state: "open" });
    informer.stop();
    await settle();
    expect(page.listeners).toBe(0);
  });

  it("closes the connection and goes quiet when stopped", async () => {
    const { server, informer, log } = setup();
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    const watch = await server.watch(0);

    informer.stop();
    expect(watch.signal.aborted).toBe(true);
    expect(informer.hasSynced).toBe(false);
    await settle();
    expect(server.watches).toHaveLength(1);
    expect(server.listRequests).toHaveLength(1);
    // The local copy stays readable.
    expect(informer.list()).toEqual([cm("a", "3")]);
    expect(log).toEqual([["add", "a"]]);
  });

  it("rejects the start promise when stopped before the first list arrived", async () => {
    vi.useFakeTimers();
    const { server, informer } = setup();
    server.lists.push(new TypeError("Failed to fetch"));
    const started = informer.start().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50);

    informer.stop();
    expect(await started).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.listRequests).toHaveLength(1);
  });

  it("returns the same promise while running and reports missed changes after a restart", async () => {
    const { server, informer, log } = setup();
    server.lists.push(list("10", [cm("a", "3"), cm("b", "4")]));
    const started = informer.start();
    expect(informer.start()).toBe(started);
    await started;
    informer.stop();
    log.length = 0;

    server.lists.push(list("30", [cm("a", "20")]));
    await informer.start();
    expect(log).toEqual([
      ["update", "a", "3"],
      ["delete", "b"],
    ]);
    expect(await server.watch(1)).toMatchObject({ signal: { aborted: false } });
  });

  it("stops calling a listener that was removed", async () => {
    const { server, informer } = setup();
    const names: unknown[] = [];
    const off = informer.on("add", (object) => names.push(object.metadata?.name));
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();

    off();
    (await server.watch(0)).send({ type: "ADDED", object: cm("b", "11") });
    await settle();
    expect(names).toEqual(["a"]);
    expect(informer.get("b", "default")).toBeDefined();
  });

  it("survives a listener that throws and reports it as an error", async () => {
    const { server, informer, log, errors } = setup();
    const broken = new Error("listener bug");
    informer.on("add", () => {
      throw broken;
    });
    informer.on("error", () => {
      throw new Error("error listener bug");
    });
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    (await server.watch(0)).send({ type: "ADDED", object: cm("b", "11") });
    await settle();

    expect(errors).toEqual([broken, broken]);
    expect(log).toEqual([
      ["add", "a"],
      ["add", "b"],
    ]);
  });

  it("keys cluster-scoped objects by name alone", async () => {
    const server = fakeServer();
    const informer = createClient({ baseUrl: "https://k8s.example.test", fetch: server.fetch })
      .resource(nodes)
      .informer();
    running.push(informer);
    server.lists.push(
      new Response(JSON.stringify({ metadata: {}, items: [{ metadata: { name: "node-1" } }] })),
    );
    await informer.start();

    expect(server.listRequests[0]?.url.pathname).toBe("/api/v1/nodes");
    expect(informer.get("node-1")).toEqual({ metadata: { name: "node-1" } });
  });

  it("asks for a random whole number of seconds between 300 and 600 as the watch timeout", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.123);
    onTestFinished(() => random.mockRestore());
    const { server, informer } = setup();
    server.lists.push(list("10", []));
    await informer.start();

    const watch = await server.watch(0);
    expect(watch.url.searchParams.get("timeoutSeconds")).toBe("337");
  });

  it("lists again without waiting when a watch that delivered events expires", async () => {
    vi.useFakeTimers();
    const { server, informer, errors } = setup();
    server.lists.push(list("10", []), list("20", []));
    await informer.start();
    (await server.watch(0)).send({ type: "ADDED", object: cm("a", "11") }, expired);

    await vi.advanceTimersByTimeAsync(0);
    expect(server.listRequests).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it("waits the shortest delay again once a watch has delivered events", async () => {
    vi.useFakeTimers();
    const { server, informer, errors } = setup();
    server.lists.push(
      new TypeError("Failed to fetch"),
      new TypeError("Failed to fetch"),
      list("10", []),
      list("20", []),
    );
    const started = informer.start();
    await vi.advanceTimersByTimeAsync(300);
    await started;
    expect(server.listRequests).toHaveLength(3);

    (await server.watch(0)).send({ type: "ADDED", object: cm("a", "11") });
    await vi.advanceTimersByTimeAsync(0);
    (await server.watch(0)).send({
      type: "ERROR",
      object: { kind: "Status", code: 401, reason: "Unauthorized" },
    });
    // Without the reset, the delay would have grown to 400 ms.
    await vi.advanceTimersByTimeAsync(99);
    expect(server.listRequests).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.listRequests).toHaveLength(4);
    expect(errors).toEqual([
      expect.any(TypeError),
      expect.any(TypeError),
      expect.objectContaining({ status: 401 }),
    ]);
  });

  it("reports no error when stopped while the watch is open", async () => {
    const { server, informer, errors } = setup();
    server.lists.push(list("10", []));
    await informer.start();
    const watch = await server.watch(0);

    informer.stop();
    await settle();
    expect(watch.signal.aborted).toBe(true);
    expect(errors).toEqual([]);
  });

  it("rejects the start promise with a message that says the informer was stopped", async () => {
    vi.useFakeTimers();
    const { server, informer } = setup();
    server.lists.push(new TypeError("Failed to fetch"));
    const started = informer.start().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);

    informer.stop();
    expect(await started).toMatchObject({
      name: "AbortError",
      message: "the informer was stopped",
    });
  });

  it("gives no unhandled rejection to a caller that does not wait for start()", async () => {
    // The unit tests run in Node; the library itself has no Node types.
    const { process } = globalThis as unknown as {
      process: {
        on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
        off(event: "unhandledRejection", listener: (reason: unknown) => void): void;
      };
    };
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      vi.useFakeTimers();
      const { server, informer } = setup();
      server.lists.push(new TypeError("Failed to fetch"));

      void informer.start();
      // The informer now waits 100 ms before it lists again.
      await vi.advanceTimersByTimeAsync(0);
      informer.stop();
      vi.useRealTimers();
      await settle();
      expect(server.listRequests).toHaveLength(1);

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("accepts a list without metadata and then watches without a version", async () => {
    const { server, informer, errors } = setup();
    server.lists.push(new Response(JSON.stringify({ items: [cm("a", "3")] })));
    await informer.start();

    expect(informer.list()).toEqual([cm("a", "3")]);
    expect(errors).toEqual([]);
    const watch = await server.watch(0);
    expect(watch.url.searchParams.has("resourceVersion")).toBe(false);
  });

  it("leaves out objects without a name, from a list and from the watch", async () => {
    const { server, informer, log, errors } = setup();
    server.lists.push(
      new Response(
        JSON.stringify({
          metadata: { resourceVersion: "10" },
          items: [{}, { metadata: { namespace: "default" } }, cm("a", "3")],
        }),
      ),
    );
    await informer.start();
    (await server.watch(0)).send(
      { type: "ADDED", object: {} },
      { type: "ADDED", object: { metadata: { namespace: "default", resourceVersion: "11" } } },
      { type: "ADDED", object: cm("b", "12") },
    );
    await settle();

    expect(log).toEqual([
      ["add", "a"],
      ["add", "b"],
    ]);
    expect(informer.list()).toEqual([cm("a", "3"), cm("b", "12")]);
    expect(errors).toEqual([]);
  });

  it("ignores a bookmark even when it carries the name of an object", async () => {
    const { server, informer, log } = setup();
    server.lists.push(list("10", [cm("a", "3")]));
    await informer.start();
    (await server.watch(0)).send(
      { type: "BOOKMARK", object: cm("a", "11") },
      { type: "BOOKMARK", object: cm("b", "12") },
    );
    await settle();

    expect(log).toEqual([["add", "a"]]);
    expect(informer.list()).toEqual([cm("a", "3")]);
  });
});

describe("Informer, when an open watch is lost", () => {
  /**
   * Starts an informer whose first watch is open. Later watch requests go as
   * `control.next` says: to the server, refused with an error, answered with
   * a response, or held without an answer, as Firefox and WebKit give none
   * until the first byte, until the test answers or refuses them.
   */
  async function opened(options: InformerOptions = {}) {
    vi.useFakeTimers();
    const server = fakeServer();
    const control: {
      next?: Error | Response | "hold" | undefined;
      /** Hold list requests as well. */
      holdLists?: boolean;
      held?: { answer: () => void; refuse: (error: unknown) => void } | undefined;
    } = {};
    const informer = createClient({
      baseUrl: "https://k8s.example.test",
      fetch: async (input, init) => {
        const watch = String(input).includes("watch=true");
        const next = watch ? control.next : control.holdLists && "hold";
        if (!next) {
          return server.fetch(input, init);
        }
        if (next instanceof Error) {
          throw next;
        }
        if (next instanceof Response) {
          return next;
        }
        return new Promise((resolve, reject) => {
          control.held = { answer: () => resolve(server.fetch(input, init)), refuse: reject };
        });
      },
    })
      .resource(configMaps)
      .informer({ namespace: "default", backoff, ...options });
    running.push(informer);
    const errors: unknown[] = [];
    informer.on("error", (error) => errors.push(error));
    server.lists.push(list("10", []));
    await informer.start();
    const first = await server.watch(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "open" });
    const held = () => control.held ?? expect.fail("no watch request held");
    return { server, informer, errors, first, control, held };
  }
  const slow = { backoff: { initialDelayMs: 60_000, jitter: 0 } };

  it("reports no error when the next watch opens within five seconds", async () => {
    const { server, informer, errors, first } = await opened();
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(0);
    // The connection still tells what happened.
    expect(informer.connection).toEqual({ state: "reconnecting", error: lost });
    await vi.advanceTimersByTimeAsync(100);
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
    expect(server.listRequests).toHaveLength(1);
  });

  it("reports the error once, five seconds after the loss, when no watch is requested by then", async () => {
    const { server, errors, first } = await opened(slow);
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(4999);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual([lost]);
    // The watch that opens later changes nothing about that.
    await vi.advanceTimersByTimeAsync(55_000);
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([lost]);
  });

  it("reports both errors at once when the next attempt fails within five seconds", async () => {
    const { server, errors, first, control } = await opened();
    const lost = new TypeError("network error");
    const refused = new TypeError("connection refused");
    control.next = refused;
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(errors).toEqual([lost, refused]);
    // A watch that opens then brings back nothing that was reported.
    control.next = undefined;
    await vi.advanceTimersByTimeAsync(200);
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([lost, refused]);
  });

  it("reports the held error before an answer that reconnecting cannot change", async () => {
    const { server, errors, first, control } = await opened();
    const lost = new TypeError("network error");
    control.next = status(403, "Forbidden");
    server.lists.push(list("20", []));
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(100);
    expect(errors).toEqual([lost, expect.objectContaining({ status: 403 })]);
  });

  it("reports no error when the next watch request finds its version expired and lists again", async () => {
    const { server, errors, first, control, held } = await opened();
    control.next = status(410, "Expired");
    control.holdLists = true;
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toEqual([]);
    control.next = undefined;
    control.holdLists = false;
    server.lists.push(list("20", []));
    held().answer();
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("reports both errors at once when the next watch is lost within five seconds as well", async () => {
    const { server, errors, first } = await opened();
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(100);
    const second = await server.watch(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(errors).toEqual([]);
    const again = new TypeError("network error again");
    second.fail(again);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([lost, again]);
    await vi.advanceTimersByTimeAsync(200);
    await server.watch(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([lost, again]);
  });

  it("holds the error again for a watch lost more than five seconds after the last loss", async () => {
    const { server, errors, first } = await opened();
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(100);
    const second = await server.watch(1);
    await vi.advanceTimersByTimeAsync(5000);
    second.fail(new TypeError("network error again"));
    await vi.advanceTimersByTimeAsync(200);
    await server.watch(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("drops the held error when stopped within the five seconds, also for the next start", async () => {
    const { server, informer, errors, first } = await opened(slow);
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(1000);
    informer.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(informer.connection).toEqual({ state: "stopped" });
    server.lists.push(list("20", []));
    await informer.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toEqual([]);
  });

  it("counts the five seconds in time the page runs, so a watch lost as the machine sleeps is no error", async () => {
    const { server, errors, first } = await opened();
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(0);
    // The page stops running for a minute: the clock goes on, the timers do
    // not. When it runs again, they fire late, and the next watch opens.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("gives the page the five seconds again each time it stops running", async () => {
    const { errors, first } = await opened(slow);
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual([lost]);
  });

  it("ends the five seconds of a watch that opened again, also when the page did not run", async () => {
    const { server, errors, first } = await opened();
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(100);
    const second = await server.watch(1);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(4900);
    // A loss now is a loss of its own, held as the first one was.
    second.fail(new TypeError("network error again"));
    await vi.advanceTimersByTimeAsync(200);
    await server.watch(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("reports no error when the next watch request is under way after five seconds", async () => {
    const { server, informer, errors, first, control, held } = await opened();
    control.next = "hold";
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errors).toEqual([]);
    expect(informer.connection.state).toBe("reconnecting");
    held().answer();
    await server.watch(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(informer.connection).toEqual({ state: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("reports the held error before the error of a request under way that fails after five seconds", async () => {
    const { errors, first, control, held } = await opened();
    control.next = "hold";
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errors).toEqual([]);
    const refused = new TypeError("connection refused");
    held().refuse(refused);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([lost, refused]);
  });

  it("holds the error of a later loss again once a request under way has opened", async () => {
    const { server, errors, first, control, held } = await opened();
    control.next = "hold";
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(10_000);
    held().answer();
    const second = await server.watch(1);
    await vi.advanceTimersByTimeAsync(0);
    second.fail(new TypeError("network error again"));
    await vi.advanceTimersByTimeAsync(200);
    held().answer();
    await server.watch(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("reports nothing more when a connection listener stops it as the watch is lost", async () => {
    const { server, informer, errors, first } = await opened(slow);
    let restart = true;
    informer.on("connection", ({ state }) => {
      if (state === "reconnecting") {
        informer.stop();
        if (restart) {
          restart = false;
          server.lists.push(list("20", []));
          void informer.start();
        }
      }
    });
    first.fail(new TypeError("network error"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(errors).toEqual([]);
  });

  it("reports nothing more when an error listener stops it on the held error", async () => {
    const { informer, errors, first, control } = await opened();
    informer.on("error", () => informer.stop());
    control.next = new TypeError("connection refused");
    const lost = new TypeError("network error");
    first.fail(lost);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([lost]);
  });

  it("reports no error when a connection listener stops it after an attempt failed", async () => {
    vi.useFakeTimers();
    const { server, informer, errors } = setup();
    server.lists.push(new TypeError("Failed to fetch"));
    informer.on("connection", (connection) => {
      if (connection.state === "connecting" && connection.error !== undefined) {
        informer.stop();
      }
    });
    void informer.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors).toEqual([]);
    expect(server.listRequests).toHaveLength(1);
  });
});

describe("Informer, when a watch opened only by its confirmation is lost", () => {
  /**
   * Starts an informer whose watch requests get no answer until the test
   * answers them, as in Firefox, and WebKit over HTTP/2, before a quiet
   * watch's first bookmark. Lists, the confirmation of a watch included, are
   * answered from `server.lists`. The first watch is opened by its
   * confirmation.
   */
  async function unanswered(options: InformerOptions = {}) {
    vi.useFakeTimers();
    const server = fakeServer();
    const requests: { answer: () => Promise<Watch>; refuse: (error: unknown) => void }[] = [];
    const informer = createClient({
      baseUrl: "https://k8s.example.test",
      fetch: async (input, init) => {
        if (!String(input).includes("watch=true")) {
          return server.fetch(input, init);
        }
        return new Promise((resolve, reject) => {
          requests.push({
            answer: async () => {
              const index = server.watches.length;
              resolve(server.fetch(input, init));
              const watch = await server.watch(index);
              await vi.advanceTimersByTimeAsync(0);
              return watch;
            },
            refuse: reject,
          });
        });
      },
    })
      .resource(configMaps)
      .informer({ namespace: "default", backoff, ...options });
    running.push(informer);
    const errors: unknown[] = [];
    informer.on("error", (error) => errors.push(error));
    server.lists.push(list("10", []));
    await informer.start();
    const request = (index: number) => requests[index] ?? expect.fail(`no watch request ${index}`);
    /** Answers the confirmation of the next watch request, and lets its second pass. */
    const confirm = async (ms = 1000) => {
      server.lists.push(list("10", []));
      await vi.advanceTimersByTimeAsync(ms);
    };
    await confirm();
    expect(informer.connection).toEqual({ state: "open" });
    expect(requests).toHaveLength(1);
    return { server, informer, errors, request, confirm };
  }

  it("reports each failure when idleTimeoutMs ends every watch before its answer", async () => {
    const { informer, errors, confirm } = await unanswered({ idleTimeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(28_999);
    expect(errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // A failed attempt: reported at once, not held for the five seconds.
    expect(errors).toEqual([expect.any(WatchTimeoutError)]);
    expect(informer.connection).toEqual({
      state: "reconnecting",
      error: expect.any(WatchTimeoutError),
    });
    // The next watch is confirmed open again, which drops nothing.
    await confirm(100 + 1000);
    expect(informer.connection).toEqual({ state: "open" });
    await vi.advanceTimersByTimeAsync(28_999);
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual([expect.any(WatchTimeoutError), expect.any(WatchTimeoutError)]);
  });

  it("reports the held error before that of a confirmed watch that fails after five seconds", async () => {
    const { informer, errors, request, confirm } = await unanswered();
    const first = await request(0).answer();
    const lost = new TypeError("network error");
    first.fail(lost);
    await confirm(100 + 1000);
    expect(informer.connection).toEqual({ state: "open" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toEqual([]);
    const refused = new TypeError("connection reset");
    request(1).refuse(refused);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([lost, refused]);
  });

  it("reports both errors at once when a confirmed watch fails within five seconds", async () => {
    const { errors, request, confirm } = await unanswered();
    const first = await request(0).answer();
    const lost = new TypeError("network error");
    first.fail(lost);
    await confirm(100 + 1000);
    const refused = new TypeError("connection reset");
    request(1).refuse(refused);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([lost, refused]);
  });

  it("drops the held error when a confirmed watch gets its own answer, even after five seconds", async () => {
    const { informer, errors, request, confirm } = await unanswered();
    const first = await request(0).answer();
    first.fail(new TypeError("network error"));
    await confirm(100 + 1000);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = await request(1).answer();
    expect(informer.connection).toEqual({ state: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
    // That watch was open: its loss is held again.
    second.fail(new TypeError("network error again"));
    await confirm(100 + 1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });

  it("holds the error of a confirmed watch that got its own answer before it was lost", async () => {
    const { errors, request, confirm } = await unanswered();
    await vi.advanceTimersByTimeAsync(60_000);
    const first = await request(0).answer();
    first.fail(new TypeError("network error"));
    await confirm(100 + 1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
  });
});
