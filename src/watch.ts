import { Backoff, type BackoffOptions, sleep } from "./backoff.ts";
import type { KubeClient } from "./client.ts";
import { ApiError } from "./errors.ts";
import type { KubeObject, Status } from "./types.ts";
import { pageReturns } from "./visibility.ts";

/** A timer that fires this much after it was due shows that the page did not run. */
const TIMER_LATE_MS = 2000;
/** How long a page that did not run gets to read what its connection holds. */
const CATCH_UP_MS = 2000;
/** How long a watch request goes unanswered before its open is confirmed another way. */
const CONFIRM_OPEN_AFTER_MS = 1000;

/** One change reported by a watch. */
export type WatchEvent<T> =
  | { type: "ADDED" | "MODIFIED" | "DELETED"; object: T }
  /**
   * Carries no change. Only `object.metadata.resourceVersion` is meaningful: a
   * watch restarted from it misses nothing.
   */
  | { type: "BOOKMARK"; object: KubeObject };

export interface WatchOptions {
  /** Namespace to watch. Omit to watch a namespaced resource across all namespaces. */
  namespace?: string | undefined;
  labelSelector?: string | undefined;
  fieldSelector?: string | undefined;
  /**
   * Report changes made after this version, normally `metadata.resourceVersion`
   * of a list. Without it the watch starts at the current state and first
   * reports every existing object as `ADDED`.
   */
  resourceVersion?: string | undefined;
  /** Ask the server for periodic `BOOKMARK` events. Defaults to `true`. */
  allowWatchBookmarks?: boolean | undefined;
  /**
   * Ask the server to end the watch after this many seconds. If the connection
   * is still open `closeGraceMs` after that, it is taken for dead and the watch
   * gives up with a {@link WatchTimeoutError}. A page that did not run when
   * that moment came, in a background tab or while the machine slept, first
   * gets two seconds to read what the connection holds.
   */
  timeoutSeconds?: number | undefined;
  /**
   * How long past `timeoutSeconds` to wait for the server to end the watch.
   * Defaults to 30000.
   */
  closeGraceMs?: number | undefined;
  /**
   * Give up with a {@link WatchTimeoutError} when the server sends nothing
   * for this long. Guards against connections that died without the browser
   * noticing, for example after the machine slept, sooner than
   * `timeoutSeconds` does. With bookmarks enabled the API server normally
   * sends something about once a minute.
   */
  idleTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface ReconnectInfo {
  /** Why the connection ended; `undefined` when the server closed it normally. */
  error: unknown;
  /** How long the watch waits before connecting again. */
  delayMs: number;
  /** The version the next connection resumes from. */
  resourceVersion: string | undefined;
}

export interface ReconnectingWatchOptions extends WatchOptions {
  backoff?: BackoffOptions | undefined;
  /** Called each time the connection ended and the watch is about to reconnect. */
  onReconnect?: ((info: ReconnectInfo) => void) | undefined;
  /**
   * Called each time a connection opens, at most once per connection: the
   * server has answered the request and its events can follow. Firefox, and
   * WebKit over HTTP/2, hand over that answer only with the first event, which
   * for a quiet watch can take a minute. So when the answer has not come
   * within a second, the watch sends one request for a single object of the
   * same collection (`limit=1`), and any answer to it from the server, an
   * error status included, opens the connection, unless the watch request
   * has failed by then.
   */
  onOpen?: (() => void) | undefined;
  /**
   * When the page becomes visible again after it was hidden for at least this
   * long, replace the connection right away, and do not wait any longer before
   * the next attempt. A connection may have died unnoticed while the page was
   * in a background tab or the machine slept; this way the watch catches up
   * as soon as the user looks at the page, not at the next deadline. Replacing
   * a connection loses nothing. Defaults to 10000; `Infinity` switches it off.
   * Has no effect where there is no `document`.
   */
  reconnectAfterHiddenMs?: number | undefined;
}

/**
 * Thrown by a watch whose connection looks dead: nothing arrived within
 * `idleTimeoutMs`, or the server did not end the watch when it was asked to.
 */
export class WatchTimeoutError extends Error {
  override readonly name: string = "WatchTimeoutError";
}

/**
 * Runs one watch request and yields its events until the server ends it.
 * `onOpen` is called once the server has answered; only
 * {@link watchWithReconnect} uses it.
 */
export async function* watchOnce<T extends KubeObject>(
  client: KubeClient,
  path: string,
  options: Omit<WatchOptions, "namespace">,
  onOpen?: () => void,
): AsyncGenerator<WatchEvent<T>, void, undefined> {
  const {
    signal,
    idleTimeoutMs,
    closeGraceMs = 30_000,
    allowWatchBookmarks = true,
    ...query
  } = options;
  // The server ends the watch by itself after timeoutSeconds. A connection
  // that outlives that has died without the browser noticing.
  let overdueAt =
    query.timeoutSeconds === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() + query.timeoutSeconds * 1000 + closeGraceMs;

  // Aborting this controller is how the request is torn down, both by the
  // timers and when the consumer stops iterating.
  const teardown = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, teardown.signal]) : teardown.signal;

  // Aborting a request should fail whatever is waiting on it, but that cannot
  // be relied on: WebKit leaves a read on a connection that died pending
  // forever. So every wait also ends by itself when the request is aborted.
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => reject(requestSignal.reason);
    if (requestSignal.aborted) {
      fail();
    } else {
      requestSignal.addEventListener("abort", fail, { once: true });
    }
  });
  aborted.catch(() => undefined);

  // The timer only runs while waiting for the server, so a slow consumer does
  // not trip it.
  async function waitFor<R>(pending: Promise<R>): Promise<R> {
    // Whatever becomes of a wait that was given up on is of no interest.
    pending.catch(() => undefined);
    const promise = Promise.race([pending, aborted]);
    const untilOverdue = overdueAt - Date.now();
    const idle = idleTimeoutMs ?? Number.POSITIVE_INFINITY;
    const delay = Math.min(idle, untilOverdue);
    if (delay === Number.POSITIVE_INFINITY) {
      return promise;
    }
    const message =
      idle <= untilOverdue
        ? `the watch received nothing for ${idle} ms`
        : "the server did not end the watch when it was due";
    const giveUp = (): void => teardown.abort(new WatchTimeoutError(message));
    const dueAt = Date.now() + Math.max(delay, 0);
    let timer = setTimeout(
      () => {
        if (Date.now() - dueAt < TIMER_LATE_MS) {
          giveUp();
          return;
        }
        // The timer is late: the page did not run for a while, because its
        // tab was in the background or the machine slept. Nothing the server
        // sent meanwhile could be read either, so the silence says nothing
        // yet. Let the page catch up on the connection before judging it.
        overdueAt = Math.max(overdueAt, Date.now() + CATCH_UP_MS);
        timer = setTimeout(giveUp, CATCH_UP_MS);
      },
      Math.max(delay, 0),
    );
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const response = await waitFor(
      client.fetchResponse({
        path,
        query: { ...query, watch: true, allowWatchBookmarks },
        signal: requestSignal,
      }),
    );
    if (!response.body) {
      throw new Error("the watch response has no body");
    }
    onOpen?.();

    // The body is one JSON document per line, delivered in arbitrary chunks.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await waitFor(reader.read());
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      // Without a trailing newline the last piece is incomplete, unless the stream is over.
      buffer = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (line.trim() !== "") {
          yield parseEvent<T>(line);
        }
      }
      if (done) {
        return;
      }
    }
  } catch (error) {
    // Not every fetch implementation rejects with the reason it was aborted
    // with; WebKit fails a body that is being read with an error of its own.
    if (signal?.aborted) {
      throw signal.reason;
    }
    if (teardown.signal.reason instanceof WatchTimeoutError) {
      throw teardown.signal.reason;
    }
    throw error;
  } finally {
    teardown.abort();
  }
}

/**
 * Keeps a watch running across connections, resuming each one from the last
 * version seen. Ends only by throwing. `onRequest` is called each time a
 * connection is about to be requested, and `onAnswer` each time the server's
 * answer to the watch request itself arrives, whether or not a confirmation
 * opened the connection before; only the informer uses them.
 */
export async function* watchWithReconnect<T extends KubeObject>(
  client: KubeClient,
  path: string,
  options: Omit<ReconnectingWatchOptions, "namespace">,
  onRequest?: () => void,
  onAnswer?: () => void,
): AsyncGenerator<WatchEvent<T>, void, undefined> {
  const {
    backoff: backoffOptions,
    onReconnect,
    onOpen,
    reconnectAfterHiddenMs = 10_000,
    ...watchOptions
  } = options;
  const { signal } = watchOptions;
  const backoff = new Backoff(backoffOptions);
  let resourceVersion = watchOptions.resourceVersion;
  const returns = pageReturns(reconnectAfterHiddenMs);
  const orReturned = (returned: AbortSignal): AbortSignal =>
    signal ? AbortSignal.any([signal, returned]) : returned;
  // What onOpen throws ends the watch, as for onReconnect; it is no
  // connection failure to retry.
  let thrown: { error: unknown } | undefined;
  const opened = (): void => {
    try {
      onOpen?.();
    } catch (error) {
      thrown = { error };
      throw error;
    }
  };

  try {
    for (;;) {
      let progressed = false;
      let failure: unknown;
      let failed = false;
      const returned = returns.signal;
      // Ending the connection from outside is only needed when onOpen throws
      // while the confirmation is answered.
      const connection = new AbortController();
      let open = false;
      const openOnce = (): void => {
        if (!open) {
          open = true;
          opened();
        }
      };
      let cancelConfirmation: (() => void) | undefined;
      try {
        onRequest?.();
        if (onOpen) {
          cancelConfirmation = confirmOpen(client, path, orReturned(returned), () => {
            try {
              openOnce();
            } catch {
              connection.abort();
            }
          });
        }
        const events = watchOnce<T>(
          client,
          path,
          {
            ...watchOptions,
            resourceVersion,
            signal: AbortSignal.any([orReturned(returned), connection.signal]),
          },
          () => {
            cancelConfirmation?.();
            onAnswer?.();
            openOnce();
          },
        );
        for await (const event of events) {
          progressed = true;
          backoff.reset();
          resourceVersion = event.object.metadata?.resourceVersion ?? resourceVersion;
          yield event;
        }
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        if (thrown) {
          throw thrown.error;
        }
        if (returned.aborted) {
          // The page is back in view. The connection may be fine, but there
          // is no telling, so it is replaced without counting as a failure.
          onReconnect?.({ error: undefined, delayMs: 0, resourceVersion });
          continue;
        }
        if (!isRetryable(error)) {
          throw error;
        }
        failure = error;
        failed = true;
      } finally {
        cancelConfirmation?.();
      }

      // A connection that delivered events and was then closed by the server is
      // the normal end of a watch; anything else waits before the next attempt.
      let delayMs = failed || !progressed ? backoff.next() : 0;
      if (failure instanceof ApiError) {
        delayMs = Math.max(delayMs, (failure.body?.details?.retryAfterSeconds ?? 0) * 1000);
      }
      onReconnect?.({ error: failure, delayMs, resourceVersion });
      try {
        await sleep(delayMs, orReturned(returns.signal));
      } catch {
        if (signal?.aborted) {
          throw signal.reason;
        }
        // The page is back in view: try now.
      }
    }
  } finally {
    returns.stop();
  }
}

/**
 * Sends one request for a single object of the watched collection once the
 * watch request has gone unanswered for {@link CONFIRM_OPEN_AFTER_MS}, and
 * calls `confirmed` if the server answers it with any status before the
 * returned function is called. The request goes the same way, with the same
 * credentials, as the watch request, so an answer to it shows that the watch
 * request reached the server too. Its body is not read. Without an answer
 * nothing is called: time alone opens nothing.
 */
function confirmOpen(
  client: KubeClient,
  path: string,
  signal: AbortSignal,
  confirmed: () => void,
): () => void {
  const cancel = new AbortController();
  const requestSignal = AbortSignal.any([signal, cancel.signal]);
  const timer = setTimeout(() => {
    client.fetchResponse({ path, query: { limit: 1 }, signal: requestSignal }).then(
      () => answered(true),
      // Any status, a refusal included, is an answer from the server;
      // everything else is no answer.
      (error: unknown) => answered(error instanceof ApiError),
    );
  }, CONFIRM_OPEN_AFTER_MS);
  const answered = (byServer: boolean): void => {
    if (byServer && !requestSignal.aborted) {
      confirmed();
    }
    cancel.abort();
  };
  return () => {
    clearTimeout(timer);
    cancel.abort();
  };
}

function parseEvent<T>(line: string): WatchEvent<T> {
  const event = JSON.parse(line) as { type: string; object: unknown };
  if (event.type === "ERROR") {
    // The request itself succeeded, so the failure arrives in the stream.
    const status = event.object as Status | undefined;
    throw new ApiError(status?.code ?? 500, status, "the watch ended with an error");
  }
  return event as WatchEvent<T>;
}

/**
 * Whether connecting again can help. Server-side trouble and throttling pass;
 * other answers from the API server (expired version, missing permission,
 * unknown resource) will not change by retrying. Everything that is not an
 * answer from the API server is a connection problem.
 */
function isRetryable(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
}
