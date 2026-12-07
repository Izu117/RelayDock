import { officeSnapshot, type Connection, type OfficeSnapshot } from "./office-snapshot.ts";

/** Same cadence and staleness rule as the daily 2D viewer: poll every 3 s, and a snapshot older than 9 s is stale when the tab returns. */
export const POLL_MS = 3000;
export const STALE_AFTER_MS = 9000;
/** How long a dropped stream or failed read may recover before connected data is called stale. */
export const RECONNECT_GRACE_MS = 6000;
/** Cadence of the page's local repaint clock (elapsed timers and relative times). */
export const CLOCK_MS = 1000;

export type WatchFeed = {
  readonly connection: Connection;
  readonly snapshot: OfficeSnapshot | null;
  start(): void;
};

export type EventSourceLike = {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  onerror: ((event: Event) => void) | null;
  close(): void;
};

type Deps = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  doc?: Pick<Document, "hidden" | "addEventListener">;
  every?: (run: () => void, ms: number) => unknown;
  eventSourceFactory?: (url: string) => EventSourceLike;
  /** 0 (default) marks a failed read stale at once; the page passes RECONNECT_GRACE_MS. */
  reconnectGraceMs?: number;
  after?: (run: () => void, ms: number) => unknown;
};

function afterTimeout(run: () => void, ms: number): void {
  const timer = setTimeout(run, ms) as unknown as { unref?: () => void };
  // Under Node (tests) a pending grace timer must not hold the process open; a browser timer id has no unref.
  timer.unref?.();
}

/** A local repaint tick that reads nothing. Skipped while hidden or while `live` is false; runs at once on return. */
export function createLocalClock(onTick: () => void, live: () => boolean, deps: Pick<Deps, "doc" | "every"> = {}): { start(): void } {
  const doc = deps.doc ?? document;
  const every = deps.every ?? ((run, ms) => window.setInterval(run, ms));
  const tick = () => { if (!doc.hidden && live()) onTick(); };
  return {
    start() {
      every(tick, CLOCK_MS);
      doc.addEventListener("visibilitychange", tick);
    },
  };
}

/**
 * One feed for the watcher. Server-sent events (/__izu/stream) are primary; the 3 s poll of /__izu/watch is the fallback
 * and the only path where EventSource is missing. While the stream is open and fresh the poll tick does nothing.
 * A failed or malformed read keeps the last snapshot and marks it "stale" (after `reconnectGraceMs` without a recovery,
 * when set); with no snapshot yet it is "unavailable". Reconnects resume the watcher's event buffer from the last cursor.
 * Hidden tabs hold no stream and do not poll. `onChange` runs after every attempt.
 */
export function createWatchFeed(onChange: () => void, deps: Deps = {}): WatchFeed {
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? Date.now;
  const doc = deps.doc ?? document;
  const every = deps.every ?? ((run, ms) => window.setInterval(run, ms));
  const factory = deps.eventSourceFactory ?? (typeof EventSource === "function" ? (url: string): EventSourceLike => new EventSource(url) : undefined);
  let connection: Connection = "connecting";
  let snapshot: OfficeSnapshot | null = null;
  let receivedAt = 0;
  let pending = false;
  let source: EventSourceLike | null = null;
  /** When the current stream was opened or last delivered an accepted snapshot. Polls never refresh it. */
  let heardAt = 0;
  let generation = 0;
  let pollFallback = false;
  const graceMs = deps.reconnectGraceMs ?? 0;
  const after = deps.after ?? afterTimeout;
  /** When the current recovery window opened; null while not recovering. */
  let lostAt: number | null = null;
  let resume = "";

  /** An out-of-order frame: behind the held cursor of the same watcher epoch, or older without a newer cursor. */
  function outdated(next: OfficeSnapshot): boolean {
    if (!snapshot) return false;
    const held = snapshot.activity, got = next.activity;
    if (held && got && held.epoch === got.epoch && got.cursor !== held.cursor) return got.cursor < held.cursor;
    return next.at < snapshot.at;
  }

  /** Takes a snapshot unless it is outdated; returns whether it was taken. */
  function receive(next: OfficeSnapshot): boolean {
    if (outdated(next)) return false;
    snapshot = next;
    receivedAt = now();
    connection = "connected";
    lostAt = null;
    if (next.activity) resume = `?since=${next.activity.cursor}&epoch=${next.activity.epoch}`;
    return true;
  }

  function markStale(): void {
    lostAt = null;
    connection = snapshot ? "stale" : "unavailable";
  }

  /** Ends an expired recovery window; true when that made the data stale. */
  function expire(): boolean {
    if (lostAt === null || now() - lostAt < graceMs) return false;
    markStale();
    pollFallback = true;
    return true;
  }

  /** A dropped stream or failed read: connected data is held for the grace window while recovery runs. */
  function fail(): void {
    if (!snapshot || connection !== "connected" || graceMs <= 0) { markStale(); return; }
    if (lostAt !== null) { expire(); return; }
    lostAt = now();
    // Repaints even if the tab is hidden by then: nothing else would on return.
    after(() => { if (expire()) onChange(); }, graceMs);
  }

  function closeStream(): void {
    const current = source;
    source = null;
    if (!current) return;
    current.onerror = null;
    current.close();
  }

  function accept(event: { data?: unknown }, from: EventSourceLike): void {
    if (from !== source || typeof event.data !== "string") return;
    let next: OfficeSnapshot | null = null;
    try { next = officeSnapshot(JSON.parse(event.data), now()); } catch { next = null; }
    if (!next || !receive(next)) return;
    generation += 1;
    heardAt = receivedAt;
    pollFallback = false;
    onChange();
  }

  /** Opens the stream when possible; returns whether one is open. */
  function openStream(): boolean {
    if (source) return true;
    if (!factory || doc.hidden) return false;
    try {
      const opened = factory("/__izu/stream" + resume);
      source = opened;
      heardAt = now();
      const read = (event: { data?: unknown }) => accept(event, opened);
      opened.addEventListener("snapshot", read);
      opened.addEventListener("message", read);
      opened.onerror = () => {
        if (source !== opened) return;
        closeStream();
        fail();
        // Polls until a reopened stream delivers. Only the tick reopens: reopening here would loop on a server that drops.
        pollFallback = true;
        onChange();
        void poll();
      };
    } catch {
      source = null;
      return false;
    }
    return true;
  }

  /** A hung stream (open, never a snapshot) polls every tick while recovery is retried, until a real snapshot arrives. */
  function tick(): void {
    if (doc.hidden) return;
    if (source && now() - heardAt >= STALE_AFTER_MS) {
      closeStream();
      // Data the fallback polls kept fresh stays connected; only old data turns stale.
      if (now() - receivedAt >= STALE_AFTER_MS) markStale();
      pollFallback = true;
      onChange();
    }
    if (expire()) onChange();
    const recovering = pollFallback || lostAt !== null;
    if (source && !recovering) return;
    if (recovering) void poll();
    if (!openStream() && !recovering) void poll();
  }

  async function poll(): Promise<void> {
    if (pending || doc.hidden) return;
    pending = true;
    const seq = ++generation;
    try {
      const response = await fetchImpl("/__izu/watch" + resume, { cache: "no-store", signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw new Error("Watch HTTP " + response.status);
      const next = officeSnapshot(await response.json(), now());
      if (!next) throw new Error("Invalid watch snapshot");
      if (seq !== generation || doc.hidden) return;
      receive(next);
    } catch {
      if (seq !== generation || doc.hidden) return;
      fail();
    } finally {
      pending = false;
      if (seq === generation && !doc.hidden) onChange();
    }
  }

  return {
    get connection() { return connection; },
    get snapshot() { return snapshot; },
    start() {
      doc.addEventListener("visibilitychange", () => {
        if (doc.hidden) { generation += 1; closeStream(); onChange(); return; }
        if (snapshot && now() - receivedAt >= STALE_AFTER_MS) { markStale(); onChange(); }
        else if (expire()) onChange();
        if (!openStream()) void poll();
      });
      every(tick, POLL_MS);
      if (!openStream()) void poll();
    },
  };
}
