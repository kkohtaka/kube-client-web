/**
 * What the page in ./index.html writes down as it runs, for the driver to read
 * afterwards. Every entry carries the time it was made, in milliseconds since
 * the epoch (`Date.now()`), the clock the library measures hidden time with.
 */
export type Entry =
  | { at: number; type: "visibility"; state: DocumentVisibilityState }
  /** A timer that was due every `tickMs` fired `ms` after the one before. */
  | { at: number; type: "gap"; ms: number }
  /**
   * A list or watch request for ConfigMaps left the page. `confirm` is the
   * list of one object (`limit=1`) with which the informer confirms a watch
   * open whose answer the browser holds back.
   */
  | { at: number; type: "list" | "watch" | "confirm" }
  | { at: number; type: "synced" }
  | { at: number; type: "add" | "update" | "delete"; name: string }
  | { at: number; type: "error"; message: string }
  /** The informer's `connection` event; `error` only for `reconnecting`, as a string. */
  | { at: number; type: "connection"; state: string; error?: string };

export interface PageRecord {
  /** How often the page's timer is due, in milliseconds. */
  tickMs: number;
  entries: Entry[];
}

declare global {
  interface Window {
    record: PageRecord;
  }
}
