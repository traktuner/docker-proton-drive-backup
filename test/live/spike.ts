/**
 * Phase 0 spike (docs/design/versioned-backup.md §15). Run through test/live/spike.sh.
 * Prints measurements as JSON lines; never prints tokens, passwords or e-mail.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runtime } from '@/server/drive';

const DIR = process.env.SPIKE_DIR!;
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

async function login() {
  const rt = await runtime();
  const urlFile = path.join(DIR, 'signin-url.txt');
  for (let attempt = 0; attempt < 36; attempt++) {
    if (rt.hasSession() && (await rt.account(true).catch(() => null))) {
      fs.rmSync(urlFile, { force: true });
      out({ signedIn: true });
      return;
    }
    const st = await rt.login.start();
    if (st.signInUrl) {
      fs.writeFileSync(urlFile, `${st.signInUrl}\n`, { mode: 0o600 });
      out({ waiting: true, attempt, urlFile, at: new Date().toISOString() });
    }
    const until = Date.now() + 10 * 60_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      const s = rt.login.status();
      if (s.state === 'authenticated' || rt.hasSession()) break;
      if (s.state === 'failed' || s.state === 'idle') break;
    }
  }
  out({ signedIn: false });
  process.exitCode = 1;
}

async function account() {
  const rt = await runtime();
  const a = await rt.account(true);
  if (!a) throw new Error('not signed in');
  out({ usedSpace: a.usedSpace, maxSpace: a.maxSpace, driveUsed: a.driveUsed });
}

const commands: Record<string, (args: string[]) => Promise<void>> = { login, account };

const [cmd, ...args] = process.argv.slice(2);
const fn = commands[cmd ?? ''];
if (!fn) {
  console.error(`usage: spike.sh <${Object.keys(commands).join('|')}> [args]`);
  process.exit(2);
}
fn(args)
  .then(async () => {
    const rt = await runtime();
    out({ requests: rt.requestStats().total });
    await rt.dispose();
    process.exit(process.exitCode ?? 0);
  })
  .catch((e) => {
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  });
