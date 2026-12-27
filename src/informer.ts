import { Backoff, type BackoffOptions, sleep } from "./backoff.ts";
import { isGone } from "./errors.ts";
import { type ResourceClient, reconnectingWatch } from "./resource-client.ts";
import type { KubeObject } from "./types.ts";
import { pageReturns } from "./visibility.ts";
import type { ReconnectingWatchOptions, WatchEvent } from "./watch.ts";

/**
 * How long a watch that was open and is lost may take to be replaced before
 * its error is reported, counted in time the page runs.
 */
const RECOVER_MS = 5000;
/** A timer that fires this much after it was due shows that the page did not run. */
const TIMER_LATE_MS = 2000;

export interface InformerOptions {
  /** Namespace to follow. Omit to follow a namespaced resource across all namespaces. */
  namespace?: string | undefined;
  labelSelector?: string | undefined;
  fieldSelector?: string | undefined;
  /** Number of objects requested per page when listing. Defaults to 500. */
  pageSize?: number | undefined;
  /**
   * Ask the server to end each watch connection after this many seconds. The
   * informer then connects again, with the token current at that moment.
   * Defaults to a random value between 300 and 600.
   */
  watchTimeoutSeconds?: number | undefined;
  /**
   * Reconnect when a watch connection stays silent for this long. Off by
   * default; a dead connection is then noticed when the server fails to end
   * the watch on time, 30 seconds after `watchTimeoutSeconds`.
   */
  idleTimeoutMs?: number | undefined;
  /** Delays between attempts after a failure. */
  backoff?: BackoffOptions | undefined;
  /**
   * When the page becomes visible again after it was hidden for at least this
   * long, replace the watch connection right away, and do not wait any longer
   * before the next attempt. The informer then catches up as soon as the user
   * looks at the page, also when the connection died unnoticed in the
   * meantime. Defaults to 10000; `Infinity` switches it off. Has no effect
   * where there is no `document`.
   */
  reconnectAfterHiddenMs?: number | undefined;
}

/**
 * The state of an informer's watch connection, for a status display. Read it
 * as `connection` and hear of each change as the `connection` event.
 */
export type InformerConnection =
  /** The informer is not started. */
  | { state: "stopped" }
  /**
   * Started, and no watch has opened yet: the first list or watch is under
   * way. Reported again for every attempt that fails before a watch opens.
   */
  | {
      state: "connecting";
      /** Why the last attempt failed, as `error` below; `undefined` before the first fails. */
      error: unknown;
    }
  /** A watch is open: changes arrive as they happen. */
  | { state: "open" }
  /**
   * The watch that was open was lost and is being replaced; the informer
   * connects again, and lists again if it has to. Reported again for every
   * further attempt that fails before a watch opens.
   */
  | {
      state: "reconnecting";
      /**
       * Why the last connection or attempt ended: what the `error` event
       * reports or holds back for five seconds, or for example an expired
       * version, which the informer handles by listing again. `undefined`
       * when the server ended the watch normally or the informer replaced it
       * because the page came back into view.
       */
      error: unknown;
    };

export interface InformerEvents<T> {
  /** An object appeared: at the first list, or later. */
  add: (object: T) => void;
  /** An object changed. `previous` is the state the informer held before. */
  update: (object: T, previous: T) => void;
  /** An object is gone. `object` is its last known state. */
  delete: (object: T) => void;
  /**
   * Something failed. The informer keeps going and tries again by itself, so
   * this is for reporting; call `stop()` to give up. Exceptions thrown by
   * other listeners are reported here as well.
   *
   * A watch that was open and is lost is reported only if, five seconds
   * after (while the page runs), no new watch has opened and none is under
   * way; README.md says more.
   */
  error: (error: unknown) => void;
  /** The state of the watch connection changed; see {@link InformerConnection}. */
  connection: (connection: InformerConnection) => void;
}

type Listeners<T> = { [E in keyof InformerEvents<T>]: Set<InformerEvents<T>[E]> };

interface Run {
  readonly abort: AbortController;
  readonly synced: Promise<void>;
  hasSynced: boolean;
  connection: InformerConnection;
  /**
   * Whether the current watch request has had its own answer. A connection
   * that only its confirmation opened and that fails before is a failed
   * attempt, not a lost open watch.
   */
  answered: boolean;
  /** Runs for {@link RECOVER_MS} after an open watch was lost with an error. */
  recovery?: Recovery | undefined;
}

interface Recovery {
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** The error of the lost watch, until it is reported. */
  held?: { error: unknown } | undefined;
  /**
   * Whether a watch request has had its own answer since: the held error is
   * then reported only with a later failure. A confirmation is not enough.
   */
  reopened: boolean;
  /** Whether a watch request is under way that has neither had its own answer nor failed yet. */
  requested: boolean;
  /** Whether the five seconds are over, and only the request under way is awaited. */
  over: boolean;
}

/** @internal */
export const stoppedConnection: InformerConnection = Object.freeze({ state: "stopped" });
/** @internal */
export const startedConnection: InformerConnection = Object.freeze({
  state: "connecting",
  error: undefined,
});

/**
 * Keeps a local copy of a set of objects up to date and reports changes.
 *
 * It lists the objects, then watches for changes from the version of that
 * list. When the watch can no longer be resumed it lists again and reports
 * the differences, so listeners never miss a change, though several changes to
 * one object may be reported as one. Obtain one from
 * {@link ResourceClient.informer}.
 */
export class Informer<T extends KubeObject> {
  readonly #resource: ResourceClient<T>;
  readonly #options: InformerOptions;
  readonly #listeners: Listeners<T> = {
    add: new Set(),
    update: new Set(),
    delete: new Set(),
    error: new Set(),
    connection: new Set(),
  };
  #store: Map<string, T> = new Map();
  #run: Run | undefined;
  /** What the last stop() reported, so that a listener can tell it from a later one. */
  #stopped: InformerConnection = stoppedConnection;

  constructor(resource: ResourceClient<T>, options: InformerOptions = {}) {
    this.#resource = resource;
    this.#options = options;
  }

  /** Registers a listener and returns a function that removes it again. */
  on<E extends keyof InformerEvents<T>>(event: E, listener: InformerEvents<T>[E]): () => void {
    const listeners: Set<InformerEvents<T>[E]> = this.#listeners[event];
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Starts following the resource. Register listeners first: every object of
   * the first list is reported as `add`.
   *
   * The promise resolves once that first list is in the local copy. It stays
   * pending while the list keeps failing (see the `error` event) and rejects
   * if the informer is stopped before. Calling `start()` on a running
   * informer returns the same promise.
   */
  start(): Promise<void> {
    if (this.#run) {
      return this.#run.synced;
    }
    const abort = new AbortController();
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const synced = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Callers that do not wait for the first list must not get an unhandled rejection.
    synced.catch(() => undefined);

    // An object of its own, so that a listener can tell it from the state of a later run.
    const connection = Object.freeze({ ...startedConnection });
    const run: Run = { abort, synced, hasSynced: false, connection, answered: false };
    this.#run = run;
    void this.#loop(run, resolve).then(() => reject(abort.signal.reason));
    // After the loop has set up what stop() tears down: a listener may stop.
    this.#emit("connection", run.connection);
    return synced;
  }

  /**
   * Stops following the resource and closes the connection. The local copy
   * stays readable but is no longer updated. After `start()` is called again,
   * the changes made in the meantime are reported.
   */
  stop(): void {
    const run = this.#run;
    this.#run = undefined;
    if (run) {
      run.abort.abort(new DOMException("the informer was stopped", "AbortError"));
      this.#stopped = Object.freeze({ ...stoppedConnection });
      this.#emit("connection", this.#stopped);
    }
  }

  /** Whether the local copy has been filled by a list since the last `start()`. */
  get hasSynced(): boolean {
    return this.#run?.hasSynced ?? false;
  }

  /** The state of the watch connection. */
  get connection(): InformerConnection {
    return this.#run?.connection ?? this.#stopped;
  }

  /** Looks an object up in the local copy. `namespace` is required for namespaced resources. */
  get(name: string, namespace?: string): T | undefined {
    return this.#store.get(namespace === undefined ? name : `${namespace}/${name}`);
  }

  /** Returns the objects in the local copy. */
  list(): T[] {
    return [...this.#store.values()];
  }

  /** Runs until the informer is stopped. Never rejects. */
  async #loop(run: Run, onSynced: () => void): Promise<void> {
    const { signal } = run.abort;
    const { namespace, labelSelector, fieldSelector, idleTimeoutMs } = this.#options;
    const { reconnectAfterHiddenMs = 10_000 } = this.#options;
    const backoff = new Backoff(this.#options.backoff);
    const returns = pageReturns(reconnectAfterHiddenMs);
    signal.addEventListener(
      "abort",
      () => {
        returns.stop();
        // A stopped informer reports nothing more, not even a held error.
        clearTimeout(run.recovery?.timer);
        run.recovery = undefined;
      },
      { once: true },
    );

    while (!signal.aborted) {
      let watched = false;
      try {
        const resourceVersion = await this.#relist(signal);
        run.hasSynced = true;
        onSynced();

        const options: ReconnectingWatchOptions = {
          namespace,
          labelSelector,
          fieldSelector,
          resourceVersion,
          timeoutSeconds:
            this.#options.watchTimeoutSeconds ?? Math.round(300 + Math.random() * 300),
          idleTimeoutMs,
          backoff: this.#options.backoff,
          reconnectAfterHiddenMs,
          signal,
          onOpen: () => this.#connect(run, { state: "open" }),
          onReconnect: ({ error }) => {
            const wasOpen = run.connection.state === "open" && run.answered;
            this.#lost(run, error);
            if (error === undefined) {
              return;
            }
            if (wasOpen && !run.recovery) {
              this.#recover(run, error);
            } else {
              this.#fail(run, error);
            }
          },
        };
        const requested = (): void => {
          run.answered = false;
          if (run.recovery) {
            run.recovery.requested = true;
          }
        };
        // Only the watch's own answer replaces a lost watch: a request that
        // its confirmation opened stays under way for the five seconds.
        const answered = (): void => {
          run.answered = true;
          const { recovery } = run;
          if (recovery?.over) {
            run.recovery = undefined;
          } else if (recovery) {
            recovery.reopened = true;
            recovery.requested = false;
          }
        };
        const events = reconnectingWatch(this.#resource, options, requested, answered);
        for await (const event of events) {
          watched = true;
          backoff.reset();
          this.#apply(event);
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        this.#lost(run, error);
        if (isGone(error)) {
          // Expected now and then: the version to resume from has expired, so
          // list again. Right away if the watch had been working. That counts
          // as a reconnect under way for a lost watch.
          if (run.recovery) {
            run.recovery.requested = true;
          }
          if (watched) {
            continue;
          }
        } else {
          this.#fail(run, error);
        }
      }
      try {
        await sleep(backoff.next(), AbortSignal.any([signal, returns.signal]));
      } catch {
        // Either the informer was stopped, which ends the loop, or the page
        // is back in view, which is the moment to try again.
      }
    }
  }

  /**
   * Holds the error of an open watch that was lost, as the `error` event
   * says. A request under way counts: Firefox and WebKit tell of a watch that
   * opened only with its first byte, which may take a minute.
   */
  #recover(run: Run, error: unknown): void {
    // A connection listener may have stopped the informer meanwhile.
    if (this.#run !== run) {
      return;
    }
    const recovery: Recovery = { held: { error }, reopened: false, requested: false, over: false };
    const wait = (): void => {
      const dueAt = Date.now() + RECOVER_MS;
      recovery.timer = setTimeout(() => {
        if (!recovery.reopened && Date.now() - dueAt >= TIMER_LATE_MS) {
          // The page did not run (a background tab, a sleep), so it could not
          // connect either. A hanging attempt still ends at its deadline.
          wait();
          return;
        }
        recovery.timer = undefined;
        if (!recovery.reopened && recovery.requested && recovery.held) {
          recovery.over = true;
          return;
        }
        run.recovery = undefined;
        if (recovery.held && !recovery.reopened) {
          this.#emit("error", recovery.held.error);
        }
      }, RECOVER_MS);
    };
    wait();
    run.recovery = recovery;
  }

  /**
   * Reports a failure of the connection. One that follows a lost watch
   * within {@link RECOVER_MS} reports the held error first: a connection
   * that keeps failing is not hidden.
   */
  #fail(run: Run, error: unknown): void {
    // A connection listener may have stopped the informer meanwhile.
    if (this.#run !== run) {
      return;
    }
    const { recovery } = run;
    const held = recovery?.held;
    if (recovery) {
      recovery.held = undefined;
    }
    if (recovery?.over) {
      run.recovery = undefined;
    }
    if (held) {
      this.#emit("error", held.error);
      // A listener may have stopped the informer on hearing it.
      if (this.#run !== run) {
        return;
      }
    }
    this.#emit("error", error);
  }

  /** Reports that a connection or attempt of the run ended. */
  #lost(run: Run, error: unknown): void {
    if (run.recovery) {
      run.recovery.requested = false;
    }
    const { state } = run.connection;
    // An attempt that was replaced before it opened leaves the reason of the
    // one before it standing.
    if (error === undefined && state !== "open") {
      return;
    }
    this.#connect(run, { state: state === "connecting" ? "connecting" : "reconnecting", error });
  }

  #connect(run: Run, connection: InformerConnection): void {
    if (this.#run === run) {
      run.connection = Object.freeze(connection);
      this.#emit("connection", run.connection);
    }
  }

  /** Replaces the local copy with a fresh list and reports what changed. */
  async #relist(signal: AbortSignal): Promise<string | undefined> {
    const { namespace, labelSelector, fieldSelector, pageSize = 500 } = this.#options;
    const next = new Map<string, T>();
    let resourceVersion: string | undefined;
    const pages = this.#resource.listPages({
      namespace,
      labelSelector,
      fieldSelector,
      limit: pageSize,
      signal,
    });
    for await (const page of pages) {
      // Every page of one list reports the version of the same snapshot.
      resourceVersion ??= page.metadata?.resourceVersion;
      for (const object of page.items) {
        const key = keyOf(object);
        if (key !== undefined) {
          next.set(key, object);
        }
      }
    }

    const previous = this.#store;
    this.#store = next;
    for (const [key, object] of next) {
      const old = previous.get(key);
      if (old === undefined) {
        this.#emit("add", object);
      } else if (old.metadata?.resourceVersion !== object.metadata?.resourceVersion) {
        this.#emit("update", object, old);
      }
    }
    for (const [key, old] of previous) {
      if (!next.has(key)) {
        this.#emit("delete", old);
      }
    }
    return resourceVersion;
  }

  #apply(event: WatchEvent<T>): void {
    if (event.type === "BOOKMARK") {
      return;
    }
    const key = keyOf(event.object);
    if (key === undefined) {
      return;
    }
    const old = this.#store.get(key);
    if (event.type === "DELETED") {
      if (this.#store.delete(key)) {
        this.#emit("delete", event.object);
      }
      return;
    }
    this.#store.set(key, event.object);
    if (old === undefined) {
      this.#emit("add", event.object);
    } else {
      this.#emit("update", event.object, old);
    }
  }

  #emit<E extends keyof InformerEvents<T>>(
    event: E,
    ...args: Parameters<InformerEvents<T>[E]>
  ): void {
    for (const listener of [...this.#listeners[event]]) {
      // A listener that started or stopped the informer has made this state
      // old: the others hear the new one instead, and not this one after it.
      if (event === "connection" && args[0] !== this.connection) {
        return;
      }
      try {
        (listener as (...values: unknown[]) => void)(...args);
      } catch (error) {
        // A broken listener must not stop the informer or starve the others.
        if (event !== "error") {
          this.#emit("error", error);
        }
      }
    }
  }
}

function keyOf(object: KubeObject): string | undefined {
  const name = object.metadata?.name;
  if (!name) {
    return undefined;
  }
  const namespace = object.metadata?.namespace;
  return namespace ? `${namespace}/${name}` : name;
}
