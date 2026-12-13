import fs from 'node:fs';
import { archiveSets } from '@/server/archive/sets';
import { setDirs, dirBytes } from '@/server/archive/paths';
import { archiveRunning } from '@/server/archive/runner';
import { ENGINE_VERSION } from '@/server/archive/restic';

export const dynamic = 'force-dynamic';

/** Settings → System → Versioned backups: local cache size, clear cache, engine version. */
export async function GET() {
  let bytes = 0;
  for (const s of archiveSets.all()) {
    const d = setDirs(s.id);
    bytes += dirBytes(d.cache) + dirBytes(d.blocks);
  }
  return Response.json({ engine: ENGINE_VERSION, sets: archiveSets.all().length, cacheBytes: bytes });
}

/** Clear the engine cache and the block cache of every set (the next run rebuilds them). */
export async function DELETE() {
  const sets = archiveSets.all();
  if (sets.some((s) => archiveRunning(s.id))) return Response.json({ error: 'A versioned backup is running. Try again when it finishes.' }, { status: 409 });
  for (const s of sets) {
    const d = setDirs(s.id);
    fs.rmSync(/*turbopackIgnore: true*/ d.cache, { recursive: true, force: true });
    fs.rmSync(/*turbopackIgnore: true*/ d.blocks, { recursive: true, force: true });
    fs.mkdirSync(/*turbopackIgnore: true*/ d.cache, { recursive: true });
    fs.mkdirSync(/*turbopackIgnore: true*/ d.blocks, { recursive: true });
  }
  return Response.json({ ok: true });
}
