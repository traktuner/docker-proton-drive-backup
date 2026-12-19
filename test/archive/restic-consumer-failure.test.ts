import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect, afterAll } from 'vitest';
import { runRestic } from '@/server/archive/restic';
import { setDirs } from '@/server/archive/paths';

/**
 * A consumer of `restic dump` output that throws (the client closed the download) must
 * not leave the stdout pipe paused: otherwise the child's 'close' never fires and
 * runRestic never settles, pinning the foreground hold and the adapter session.
 * Uses a stand-in binary so no real restic is needed.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-consumer-'));
const fake = path.join(tmp, 'fake-restic');
fs.writeFileSync(fake, '#!/bin/sh\nexec head -c 52428800 /dev/zero\n', { mode: 0o755 });
const prevBin = process.env.RESTIC_BIN;
process.env.RESTIC_BIN = fake;
afterAll(() => {
  if (prevBin === undefined) delete process.env.RESTIC_BIN;
  else process.env.RESTIC_BIN = prevBin;
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('settles when onStdout throws mid-stream', async () => {
  let calls = 0;
  const res = await runRestic(['dump'], {
    dirs: setDirs('consumer-failure', path.join(tmp, 'sets')),
    adapterEnv: {},
    onStdout: () => {
      calls++;
      if (calls === 3) throw new TypeError('Invalid state: Controller is already closed');
    },
  });
  expect(res.killed).toBe(true);
  expect(calls).toBe(3); // no further chunks are handed to a failed consumer
}, 20_000);
