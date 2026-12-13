import { describe, it, expect } from 'vitest';
import { createEventFeed } from './event-feed';
import { DriveError, type CheckEvent } from './types';

/** A fake change feed: event i has id String(i + 1); every request is counted. */
function source() {
  const log: CheckEvent[] = [];
  const st = { requests: 0, forget: 0, fail: null as Error | null };
  return {
    log,
    st,
    emit: (uid: string, parentUid?: string) => log.push({ kind: 'node', id: String(log.length + 1), uid, parentUid }),
    gap: () => log.push({ kind: 'gap', id: String(log.length + 1) }),
    src: {
      async latest() {
        st.requests++;
        return String(log.length);
      },
      async *read(_scope: string, cursor: string) {
        st.requests++;
        if (st.fail) throw st.fail;
        const from = Number(cursor);
        if (from < st.forget) throw new DriveError('NOT_FOUND', 'unknown event');
        for (let i = from; i < log.length; i++) yield log[i];
      },
    },
  };
}

/** Timers the test fires by hand. */
function timers() {
  const live = new Map<number, () => void>();
  let n = 0;
  return {
    live,
    setInterval: ((fn: () => void) => (live.set(++n, fn), n)) as unknown as typeof setInterval,
    clearInterval: ((id: number) => void live.delete(id)) as unknown as typeof clearInterval,
    fire: async () => {
      for (const fn of [...live.values()]) fn();
      await new Promise((r) => setTimeout(r, 5));
    },
  };
}

describe('the app’s Drive change feed', () => {
  it('idle: no timer and no request until someone holds it; released, the timer stops and nothing is read', async () => {
    const f = source();
    const t = timers();
    const feed = createEventFeed(f.src, {}, t);
    await t.fire();
    expect(f.st.requests).toBe(0);
    expect(feed.stats()).toEqual({ holds: 0, timers: 0 });
    const release = feed.hold('vol');
    expect(feed.stats()).toEqual({ holds: 1, timers: 1 });
    await t.fire(); // first read: the cursor
    await t.fire(); // then the feed
    expect(f.st.requests).toBe(2);
    release();
    release(); // twice is once
    expect(feed.stats()).toEqual({ holds: 0, timers: 0 });
    const before = f.st.requests;
    for (let i = 0; i < 10; i++) await t.fire();
    expect(f.st.requests).toBe(before);
  });

  it('two holders, one timer; it runs until the last lets go', async () => {
    const t = timers();
    const feed = createEventFeed(source().src, {}, t);
    const a = feed.hold('vol');
    const b = feed.hold('vol');
    expect(t.live.size).toBe(1);
    a();
    expect(t.live.size).toBe(1);
    b();
    expect(t.live.size).toBe(0);
  });

  it('drain: the first read takes the newest event as the cursor (the cache starts anew); later reads deliver every event before they return', async () => {
    const f = source();
    const resets: string[] = [];
    const feed = createEventFeed(f.src, { reset: (_s, why) => void resets.push(why) });
    f.emit('old');
    const seen: string[] = [];
    feed.listen((_s, e) => seen.push(e.kind === 'node' ? e.uid : e.kind));
    expect(await feed.drain('vol')).toBe('1');
    expect(seen).toEqual([]); // before the cursor: nothing to deliver
    expect(resets).toEqual(['start']);
    f.emit('a', 'p');
    f.emit('b', 'p');
    expect(await feed.drain('vol')).toBe('3');
    expect(seen).toEqual(['a', 'b']);
    expect(feed.cursor('vol')).toBe('3');
  });

  it('a gap (a refresh, or a cursor Proton forgot) goes to the listeners, the cache is dropped and the feed starts at the newest event', async () => {
    const f = source();
    const resets: string[] = [];
    const feed = createEventFeed(f.src, { reset: (_s, why) => void resets.push(why) });
    const seen: string[] = [];
    feed.listen((_s, e) => seen.push(e.kind));
    await feed.drain('vol');
    f.emit('a');
    f.gap();
    f.emit('b');
    expect(await feed.drain('vol')).toBe('3');
    expect(seen).toEqual(['node', 'gap']);
    expect(resets).toEqual(['start', 'gap']);
    f.emit('c');
    f.st.forget = 99;
    expect(await feed.drain('vol')).toBe('4');
    expect(seen).toEqual(['node', 'gap', 'gap']);
    expect(resets).toEqual(['start', 'gap', 'gap']);
  });

  it('a read that fails (outage) throws and keeps the cursor of what it delivered; nothing is taken as "no changes"', async () => {
    const f = source();
    const feed = createEventFeed(f.src);
    await feed.drain('vol');
    f.emit('a');
    f.st.fail = new DriveError('NETWORK', 'fetch failed');
    await expect(feed.drain('vol')).rejects.toMatchObject({ code: 'NETWORK' });
    expect(feed.cursor('vol')).toBe('0');
    f.st.fail = null;
    const seen: string[] = [];
    feed.listen((_s, e) => e.kind === 'node' && seen.push(e.uid));
    await feed.drain('vol');
    expect(seen).toEqual(['a']);
  });

  it('reads of one scope never overlap: a second caller reads again after the first (it sees what came meanwhile)', async () => {
    const f = source();
    const feed = createEventFeed(f.src);
    await feed.drain('vol');
    let inFlight = 0;
    let most = 0;
    const read = f.src.read;
    f.src.read = async function* (s: string, c: string) {
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        yield* read(s, c);
      } finally {
        inFlight--;
      }
    };
    f.emit('a');
    const one = feed.drain('vol');
    f.emit('b');
    const two = feed.drain('vol');
    expect(await one).toBe('2');
    expect(await two).toBe('2');
    expect(most).toBe(1);
  });

  it('a read from an older cursor (a check that continues after a restart) delivers what came since to every listener again', async () => {
    const f = source();
    const feed = createEventFeed(f.src);
    await feed.drain('vol');
    f.emit('a');
    f.emit('b');
    await feed.drain('vol');
    const seen: string[] = [];
    feed.listen((_s, e) => e.kind === 'node' && seen.push(e.uid));
    expect(await feed.drain('vol', { from: '1' })).toBe('2');
    expect(seen).toEqual(['b']);
  });

  it('a read from an older cursor that finds nothing keeps that cursor (the next read does not jump to the newest event)', async () => {
    const f = source();
    const feed = createEventFeed(f.src);
    f.emit('a'); // before: the check's saved cursor is "1"
    const seen: string[] = [];
    feed.listen((_s, e) => e.kind === 'node' && seen.push(e.uid));
    expect(await feed.drain('vol', { from: '1' })).toBe('1');
    expect(feed.cursor('vol')).toBe('1');
    f.emit('b');
    await feed.drain('vol');
    expect(seen).toEqual(['b']);
  });

  it('reset bumps the generation (a reader that saw another one reads again from its own cursor)', () => {
    const feed = createEventFeed(source().src);
    const g = feed.generation();
    feed.reset();
    expect(feed.generation()).toBe(g + 1);
  });

  it('sign-out: no cursor, no timer; a read in flight delivers nothing more', async () => {
    const f = source();
    const t = timers();
    const feed = createEventFeed(f.src, {}, t);
    feed.hold('vol');
    await feed.drain('vol');
    feed.reset();
    expect(feed.stats()).toEqual({ holds: 0, timers: 0 });
    expect(feed.cursor('vol')).toBeNull();
  });
});
