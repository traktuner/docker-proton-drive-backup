import { describe, it, expect } from 'vitest';
import { archiveSets } from '@/server/archive/sets';
import { repoCatalog } from '@/server/archive/catalog';
import { noteFolderChanged, changedFolders } from '@/server/archive/events';

/** Drive's change feed reports the folder and the node, as the runtime does (src/server/proton/runtime.ts). */
const feed = (change: { uid: string; parentUid?: string; trashed?: boolean; deleted?: boolean }) => {
  if (change.parentUid) noteFolderChanged(change.parentUid, change);
  noteFolderChanged(change.uid, change);
};

let setId: string;
/** What the next run would list. */
const listed = () => changedFolders(setId).sort();

describe('Versioned: its own uploads in Drive’s change feed', () => {
  const fresh = () => {
    // A new set without any reported folder (the module keeps its state across tests).
    for (const a of archiveSets.all()) archiveSets.delete(a.id);
    const s = archiveSets.create({ name: `V${Math.random()}`, sourcePaths: ['/x'], targetPath: '/' });
    const tag = s.id.slice(0, 8);
    archiveSets.setLayout(s.id, { repo: `repo-${tag}`, data: `data-${tag}`, d00: `d00-${tag}`, d01: `d01-${tag}` }, `top-${tag}`);
    setId = s.id;
    return tag;
  };

  it('an upload the catalog has in that folder does not make the next run list the folder', () => {
    const t = fresh();
    repoCatalog.put(setId, { type: 'data', name: 'a'.repeat(64), size: 1, nodeUid: `n1-${t}`, parentUid: `d00-${t}` });
    feed({ uid: `n1-${t}`, parentUid: `d00-${t}` });
    expect(listed()).toEqual([]);
  });

  it('a node the catalog does not know makes the folder listed', () => {
    const t = fresh();
    feed({ uid: `stranger-${t}`, parentUid: `d00-${t}` });
    expect(listed()).toEqual([`d00-${t}`]);
  });

  for (const how of ['trashed', 'deleted'] as const)
    it(`a catalogued node ${how} makes its folder listed`, () => {
      const t = fresh();
      repoCatalog.put(setId, { type: 'data', name: 'b'.repeat(64), size: 1, nodeUid: `n2-${t}`, parentUid: `d00-${t}` });
      feed({ uid: `n2-${t}`, parentUid: `d00-${t}`, [how]: true });
      expect(listed()).toEqual([`d00-${t}`]);
    });

  it('a catalogued node moved to another folder makes both folders listed (the one it left too)', () => {
    const t = fresh();
    repoCatalog.put(setId, { type: 'data', name: 'c'.repeat(64), size: 1, nodeUid: `n3-${t}`, parentUid: `d00-${t}` });
    feed({ uid: `n3-${t}`, parentUid: `d01-${t}` });
    expect(listed()).toEqual([`d00-${t}`, `d01-${t}`]);
  });

  it('a gap in the feed makes every folder of the set listed', () => {
    const t = fresh();
    noteFolderChanged('*');
    expect(listed()).toEqual([`d00-${t}`, `d01-${t}`, `data-${t}`, `repo-${t}`].sort());
  });
});
