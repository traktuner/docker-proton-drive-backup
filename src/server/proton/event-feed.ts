import { DriveError, type CheckEvent } from './types';

/**
 * Drive's change feed for the whole app: one cursor per event scope, read on the
 * app's own timer only while someone needs it (a run, Drive browsing, a Check on
 * Drive), so an idle container makes no requests. The SDK's subscribeToTreeEvents
 * polls every 30 s for as long as the process lives (its EventManager.stop() has no
 * caller; dispose() only removes the listener), so the app reads with iterateEvents.
 *
 * Every event read goes to every listener (the runtime's cache and folder callbacks,
 * a running Check on Drive). A read from an older cursor (a check that continues
 * after a restart) is delivered to all of them again: they are idempotent.
 */
export interface FeedSource {
  /** The newest event id of the scope (where a new cursor starts). */
  latest(scope: string, signal?: AbortSignal): Promise<string>;
  /** Events after `cursor`, oldest first; a cursor Proton no longer knows throws DriveError NOT_FOUND. */
  read(scope: string, cursor: string, signal?: AbortSignal): AsyncIterable<CheckEvent>;
}

export interface FeedHooks {
  /** A new cursor (none before, or after a gap): what was cached may be stale. */
  reset?(scope: string, why: 'start' | 'gap'): Promise<void> | void;
  log?(msg: string): void;
}

export type FeedListener = (scope: string, ev: CheckEvent) => void;

export interface EventFeed {
  /**
   * Read the scope's feed up to now and deliver every event before returning the cursor
   * reached (one read per scope at a time; a caller waits for a read in flight, then reads
   * again). `from`: read from this cursor instead (it may be older than the feed's).
   * Without a cursor yet, the newest event becomes the cursor. A gap (refresh, removed
   * tree, unknown cursor) is delivered as a `gap` event, then the feed starts anew.
   */
  drain(scope: string, o?: { from?: string; signal?: AbortSignal }): Promise<string>;
  /** Read every `everyMs` until the returned function is called; no timer while nobody holds the scope. */
  hold(scope: string): () => void;
  listen(cb: FeedListener): () => void;
  cursor(scope: string): string | null;
  /** Bumped by reset(): a reader that saw another value may have missed events (it reads again from its own cursor). */
  generation(): number;
  /** Holders and running timers (diagnostics, tests). */
  stats(): { holds: number; timers: number };
  /** Sign-out: no cursor, no timer. */
  reset(): void;
}

export function createEventFeed(
  src: FeedSource,
  hooks: FeedHooks = {},
  o: { everyMs?: number; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {},
): EventFeed {
  const every = o.everyMs ?? 30_000;
  const setI = o.setInterval ?? setInterval;
  const clearI = o.clearInterval ?? clearInterval;
  const listeners = new Set<FeedListener>();
  const scopes = new Map<string, { cursor: string | null; chain: Promise<unknown>; holds: number; timer: ReturnType<typeof setInterval> | null }>();
  let epoch = 0; // bumped by reset(): a read in flight then delivers nothing more
  const of = (scope: string) => {
    let s = scopes.get(scope);
    if (!s) scopes.set(scope, (s = { cursor: null, chain: Promise.resolve(), holds: 0, timer: null }));
    return s;
  };
  const deliver = (scope: string, ev: CheckEvent) => {
    for (const cb of listeners) {
      try {
        cb(scope, ev);
      } catch (e) {
        hooks.log?.(`event listener failed: ${e instanceof Error ? e.message : e}`);
      }
    }
  };

  const readOnce = async (scope: string, from: string | undefined, signal?: AbortSignal): Promise<string> => {
    const s = of(scope);
    const mine = epoch;
    const start = from ?? s.cursor;
    if (start == null) {
      const id = await src.latest(scope, signal);
      if (mine !== epoch) return id;
      s.cursor = id;
      await hooks.reset?.(scope, 'start');
      return id;
    }
    const gap = async (id: string) => {
      deliver(scope, { kind: 'gap', id });
      s.cursor = await src.latest(scope, signal);
      await hooks.reset?.(scope, 'gap');
      return s.cursor;
    };
    let at = start;
    try {
      for await (const ev of src.read(scope, start, signal)) {
        if (mine !== epoch) return at;
        if (ev.kind === 'gap') return await gap(ev.id);
        deliver(scope, ev);
        at = ev.id;
        s.cursor = at;
      }
    } catch (e) {
      if (e instanceof DriveError && e.code === 'NOT_FOUND' && mine === epoch) return await gap(at);
      throw e;
    }
    // Read through: this is the position, also when nothing came (a read from an older cursor must not leave none).
    if (mine === epoch) s.cursor = at;
    return at;
  };

  const feed: EventFeed = {
    drain(scope, opt = {}) {
      const s = of(scope);
      const run = s.chain.then(
        () => readOnce(scope, opt.from, opt.signal),
        () => readOnce(scope, opt.from, opt.signal),
      );
      s.chain = run.catch(() => {});
      return run;
    },
    hold(scope) {
      const s = of(scope);
      s.holds++;
      if (!s.timer) {
        s.timer = setI(() => {
          feed.drain(scope).catch((e) => hooks.log?.(`events: ${e instanceof Error ? e.message : e}`));
        }, every);
        (s.timer as { unref?: () => void }).unref?.();
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        s.holds = Math.max(0, s.holds - 1);
        if (!s.holds && s.timer) {
          clearI(s.timer);
          s.timer = null;
        }
      };
    },
    listen(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    cursor: (scope) => scopes.get(scope)?.cursor ?? null,
    generation: () => epoch,
    stats() {
      let holds = 0;
      let timers = 0;
      for (const s of scopes.values()) {
        holds += s.holds;
        if (s.timer) timers++;
      }
      return { holds, timers };
    },
    reset() {
      epoch++;
      for (const s of scopes.values()) if (s.timer) clearI(s.timer);
      scopes.clear();
    },
  };
  return feed;
}
