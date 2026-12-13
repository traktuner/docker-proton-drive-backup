// Runs once when the Next.js server process boots.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Log instead of crashing on a stray rejection. Node 15+ terminates the process
    // on an unhandled rejection by default; a single fire-and-forget slip (e.g. a
    // background backup task) should not take the whole server down.
    process.on('unhandledRejection', (reason) => {
      console.error('[unhandledRejection]', reason);
    });

    // Container stop: with NEXT_MANUAL_SIG_HANDLE (set in the image) Next leaves
    // SIGTERM/SIGINT to us. Versioned runs get a clean stop (the engine removes its
    // lock) for at most 25 s; then the process exits as Next would.
    if (process.env.NEXT_MANUAL_SIG_HANDLE) {
      let stopping = false;
      const onSignal = (sig: 'SIGTERM' | 'SIGINT') => {
        if (stopping) process.exit(sig === 'SIGINT' ? 130 : 143); // a second signal: at once
        stopping = true;
        // A running "Check on Drive" keeps its checkpoints and continues after the start.
        const check = import('./server/drive-check').then(({ suspendChecks }) => suspendChecks(5_000)).catch(() => {});
        void import('./server/archive/runner')
          .then(({ stopAllArchiveRuns }) => Promise.all([stopAllArchiveRuns(25_000), check]))
          .catch((e) => console.error('[shutdown]', e))
          .finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
      };
      process.on('SIGTERM', () => onSignal('SIGTERM'));
      process.on('SIGINT', () => onSignal('SIGINT'));
    }

    // Recovery: repair any source paths an older edit accidentally doubled under
    // LOCAL_ROOT (e.g. "/sources/sources/…") before anything runs against them.
    try {
      const { healDoubledSourcePaths } = await import('./server/db');
      healDoubledSourcePaths();
    } catch (e) {
      console.error('[heal] source-path recovery failed:', e);
    }

    // Web access: read the configuration once at boot, so a configuration error or
    // the "not protected" warning is in the log right away, not only at the first
    // request.
    try {
      const { authConfig } = await import('./server/auth-config');
      authConfig();
    } catch (e) {
      console.error('[web-auth] could not read the web access configuration at start:', e);
    }

    // Opens (and, on the first start of this release, migrates) the DB, then
    // records whether an existing CLI-era session is being taken over.
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { initAccountOrigin, SESSION_DIR } = await import('./server/drive');
      initAccountOrigin(fs.existsSync(path.join(SESSION_DIR, 'auth-session.json')));
    } catch (e) {
      console.error('[startup] migration/session check failed:', e);
      throw e;
    }

    // Rescue mode (docker run … rescue): restore only, no config import, no schedule.
    if (process.env.PDB_RESCUE === '1') {
      console.log('[rescue] rescue mode: sign in, import a versioned backup, restore into /restore');
      return;
    }

    // Declarative deploy: import backup sets from CONFIG_DIR if present.
    const { autoImportFromConfigDir } = await import('./server/config');
    autoImportFromConfigDir();

    const { startScheduler } = await import('./server/scheduler');
    startScheduler();
  }
}
