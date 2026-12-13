# Versioned backup mode

Design document for the "Versioned" backup mode (release 2.0.0). It is the English
version of concept v2 (German, reviewed by Fable 5.2: 7 blockers, 15 majors and
8 minors fixed), dated 2026-12-12. Where the implementation had to deviate from
the concept, the section says so under **Deviation**, with the reason. The
measured numbers of the spike are in [section 15](#15-spike-measurements).

A new mode for backup sets: a backup with deduplication and versioning. The data
is stored on Drive as encrypted data blocks. restic does the work in the
background. We provide the connection to Proton Drive, the local cache, parity
against data loss and the UI.

- restic 0.20.0 (2026-11-19)
- Proton Drive SDK 0.25.0
- Target: release 2.0.0 (the concept said "after 1.1.0"; 1.1.0 was never released
  and is part of 2.0.0)

## Contents

0. [Open decisions](#0-open-decisions)
1. [Goal and scope](#1-goal-and-scope)
2. [Architecture](#2-architecture)
3. [Layout on Drive](#3-layout-on-drive)
4. [REST adapter](#4-rest-adapter)
5. [Local state](#5-local-state)
6. [Engine parameters](#6-engine-parameters)
7. [Flows](#7-flows)
8. [Performance](#8-performance)
9. [Parity and repair](#9-parity-and-repair)
10. [Keys and security](#10-keys-and-security)
11. [Emergency restore without the app](#11-emergency-restore-without-the-app)
12. [User interface](#12-user-interface)
13. [Database and rollback](#13-database-and-rollback)
14. [Operations and tests](#14-operations-and-tests)
15. [Spike measurements](#15-spike-measurements)
16. [Phases](#16-phases)

## 0. Open decisions

The owner decides these points. The concept is written according to the
recommendation. **The owner accepted all eight recommendations.**

| # | Question | Recommendation (accepted) |
|---|---|---|
| 1 | Pack size | 32 MiB as the assumption, because it fits the upload budget of the SDK. The spike compares 16, 32 and 64 MiB. |
| 2 | Deleted packs that are still members of a parity group | Leave them on Drive and only mark them "retired" in the catalog. That costs no request. An emergency restic sees them as unused packs, which is harmless for a restore. |
| 3 | Warning file | The set folder holds exactly two entries: `! DO NOT TOUCH - READ ME.txt` and the folder `backup data - do not modify`. The warning is visible in every sort order. |
| 4 | Copy of the recovery key on Drive | On by default. The modal says that sharing the folder also shares the key. |
| 5 | May the warning file name restic? | Yes. It is not part of the app UI, and whoever restores in an emergency needs the name. |
| 6 | Rescue mode in the image as the first emergency path | Yes. rclone stays as the second path. (Later replaced by "download with Proton's apps + restic", see §11.) |
| 7 | Structure check after every run? | No, weekly together with the data check. |
| 8 | Optional `/restore` volume | Yes, optional, documented in the compose file. Without this volume there is only the download. |

## 1. Goal and scope

The new mode appears as a fourth tile next to "Add new", "Backup" and "Mirror".
The UI calls it "Versioned". The word restic does not appear in the UI, only in
the README, in the warning file and in the diagnostics export.

| Mode | On Drive | Good for |
|---|---|---|
| Add new / Backup / Mirror (as today) | Every file 1:1, visible in the Proton web app and the apps | Photos, documents, anything you want to view or share on Drive |
| Versioned (new) | Encrypted data blocks, no readable single files | Many versions, duplicates, server data, database dumps, VM images |

- Unchanged: the file modes, their code and existing backups. Versioned sets live
  in their own tables. Older images do not see them and never run them
  ([section 13](#13-database-and-rollback)).
- Out of scope: converting existing file backups. To switch, create a Versioned
  set on the same sources and let both run in parallel.

### Glossary

| Technical (code, README) | In the UI |
|---|---|
| restic repository | backup data |
| snapshot | version |
| forget + retention rules | Keep versions |
| prune, stripe compaction | clean up |
| check, check --read-data-subset | verify |
| pack file | data block (only in error messages) |
| parity | extra protection |
| restic password | recovery key |
| restic itself | backup engine |

## 2. Architecture

restic runs as a child process of the app and talks HTTP (REST protocol
version 2) to an adapter inside our app. The adapter serves every request through
the Proton Drive SDK.

```mermaid
flowchart LR
  UI[Web UI] -->|start, progress, versions| APP[App / scheduler]
  APP -->|spawn, --json| R[restic 0.20]
  R -->|REST v2, 127.0.0.1, token| AD[REST adapter]
  AD --> SP[(Spool)]
  AD --> KAT[(Catalog)]
  AD --> BC[(Block cache)]
  AD --> PW[Parity worker]
  AD -->|SDK 0.25, one session| PD[(Proton Drive)]
  R --> RC[(Engine cache)]
  APP --> BI[(Versions index)]
```

- Binary: restic for amd64 in the image, pinned version, verified at build time
  with `ADD --checksum`. Renovate updates it with its own regex manager. The
  BSD-2 license is in the image.
- Adapter: reachable only on 127.0.0.1, with a random port and a random token per
  run, passed through `RESTIC_REST_USERNAME` and `RESTIC_REST_PASSWORD`. None of
  this appears in the process list.
- One Proton session for the adapter, the file modes and the UI. Rate limits and
  token refresh therefore apply to everything together.
- The adapter absorbs back-pressure itself. restic ignores `Retry-After` and gives
  up after 15 minutes of backoff. The adapter therefore does not pass Proton rate
  limits to restic as errors. It holds the request while the SDK waits.
- Packs are uploaded one after the other. The SDK upload queue admits a new upload
  only while less than 40 MiB are in flight (`upload/queue.ts`). One large pack
  therefore blocks everything else. So exactly one pack upload runs at a time,
  plus one slot for small files such as locks, index and snapshot.
**Deviation (parallel pack uploads):** the spike measured one pack upload at a
time at 4.0 MB/s against 4.9 MB/s for the file mode on the same 2 GB. The SDK's
queue admits a second upload while less than 40 MiB are in flight, so a second
32 MiB pack can run next to the first. Two at a time reached 5.0 MB/s. The adapter
therefore runs two pack uploads plus one slot for small files
(`-o rest.connections=3`; `PDB_PACK_UPLOADS` 1–3 overrides). Peak memory of the
app rose from 408 to 569 MiB in that run.

- Queue: backup runs of all sets share one queue. Verify and clean-up yield: a
  scheduled backup run ends them cleanly, and they continue the next night.

**Decision:** restic instead of Kopia or our own engine. The format is documented
and widely used, files are written only once (fits Drive), and the REST protocol
is small. No tool offers parity over files; we build that ourselves.

## 3. Layout on Drive

```
<target folder>/
  <set name> (versioned)/
    ! DO NOT TOUCH - READ ME.txt
    backup data - do not modify/
      owner.json                 installation ID, last run (guard against two writers)
      repo/                      standard restic layout
        config  keys/  index/  snapshots/  locks/
        data/00/ … data/ff/
      parity/
        stripes/00/ … ff/        parity files, spread by hash
        manifest/                one small file per sealed generation
        meta/                    copies of config, keys/, snapshots/
      key/                       optional: copy of the recovery key
```

- The set folder holds only the warning file and one folder whose name is itself
  a warning. With only two entries, both are visible at once in every sort
  order. Measured: the Proton web app lists folders first, so `backup data - do
  not modify` comes first and the warning file second; the "!" does not move the
  file above the folder. The owner accepted this layout.
- The README names a limit of about 30,000 items per folder. With 256 subfolders
  under `data/` and `stripes/`, 1 TB in 32 MiB packs puts about 130 files in one
  folder.
- The warning file is checked on every run and recreated when needed.
- The field "Drive folder (optional)" at creation also gets the suffix
  " (versioned)".

### Content of the warning file

```
DO NOT TOUCH THIS FOLDER
========================

This folder is a versioned backup made by Proton Drive Backup.
It holds your files as encrypted, deduplicated data blocks. You cannot open
them here, and you do not need to.

Do not rename, move or delete anything in this folder. A missing block can
make files in older versions unrecoverable. If something was deleted by
mistake, restore it from the Proton Drive trash, then click "Verify" for this
backup set in the app. Emptying the Drive trash removes this safety net.

To restore files, use the app: Backup sets → this set → Versions.

Without the app (for example after a disk failure):
  The data is a standard restic repository (https://restic.net) in
  "backup data - do not modify/repo". You need the recovery key or the
  recovery file of this backup set. See "Restore without the app" in the README:
  https://github.com/traktuner/docker-proton-drive-backup
```

**Deviation (warning file):** the shipped text names both emergency paths (rescue
mode; download `repo` with Proton's apps and run restic), see §11.

## 4. REST adapter

| restic asks | The adapter does |
|---|---|
| `POST /?create=true` | Create the folder structure, warning file, `owner.json` and catalog |
| `GET /{type}/` | List from the catalog with `Content-Type: application/vnd.x.restic.rest.v2`. Without this header restic sends one HEAD request per file. Exception `locks/`: the list comes live from Drive (two requests), so foreign locks are visible. |
| `HEAD /{type}/{name}` | From the catalog, with exact `Content-Length` |
| `POST /{type}/{name}` | Write the body to the spool under `/data` while computing SHA-256. Except for `config`, the hash must match the name, otherwise 400. Then upload from the spool. Only after Proton confirmed: catalog entry, pack to the parity worker, response exactly 200. If the same name is sent again after a finished upload: 200 without upload. |
| `GET` with `Range` | Exact `Content-Length`, status 206. Single-file restores read through the SDK's seekable stream. Whole packs (verify, repack, large restore) through `downloadToStream`, which checks block hashes and loads 10 blocks in parallel. Every stream is closed in `finally`, because otherwise it holds one of 5 download slots. |
| `DELETE` pack | No Proton request. The catalog marks the pack "retired"; it disappears from list and HEAD. It is gone only when its parity group is dissolved or re-encoded ([section 9](#9-parity-and-repair)). Response exactly 200. |
| `DELETE` lock, index, snapshot | Move to the trash and delete permanently right away (`trashNodes`, then `deleteNodes`) |

### Errors and status codes

- Rate limit, network error, 5xx at Proton: the adapter waits itself and holds the
  request. Only when it cannot wait does it answer 503. If it sees no byte of
  progress for 10 minutes, it aborts the transfer. restic runs with
  `--stuck-request-timeout 60m`, so restic's watchdog does not fire before the
  adapter's.
- File in the catalog but gone at Proton: the catalog marks it missing and the
  repair chain starts ([section 9](#9-parity-and-repair)). If the repair fails, the
  answer is 404 and the set shows "Needs repair". Never 404 before that: restic
  treats 404 as final.
- Proton storage full: 507. restic stops at once, the UI shows "Storage full".
- Same name at the same time: a mutex per name makes sure POST, DELETE and a
  repeated POST do not overtake each other. DELETE aborts a running upload. An
  aborted upload leaves no catalog entry; the SDK discards the draft.

### Locks

- restic considers a lock stale only after 30 minutes, unless hostname and PID
  match. After a container restart neither matches.
- The catalog therefore records which run created which lock. When a run starts,
  the adapter deletes locks of runs that are no longer alive. It never touches
  foreign locks.
- Read-only actions of the UI (list, download) run with `--no-lock` under the
  app's own lock of the set.
- The compose file gets `stop_grace_period: 60s`, so restic can still remove its
  lock when the container stops.

Changes in the set folder, for example a move in the Proton web app, are reported
by the existing event subscription (`runtime.ts`). The affected catalog entries
are then marked "to check". Drift is noticed without listing folders.

## 5. Local state

Everything lives under `/data/archive/<set-id>/`, including temp, cache and the
engine's HOME. With a read-only root filesystem `/tmp` is a tmpfs and counts
toward container memory, so never write there.

| Part | Content | Size | Rebuildable from |
|---|---|---|---|
| Engine cache | Index, snapshots, packs with directory trees. Never file contents (`cache/backend.go:49-57`) | 0.1–1 % of the data | Drive, automatically |
| Catalog | Name, type, size, Drive ID, state of every repo file, creator of every lock | ~200 B per file | Drive folder listings |
| Parity bookkeeping | Groups, members, generations | small | `parity/manifest/` on Drive |
| Spool | Packs between receipt and confirmed upload | ≤ 2 packs | not needed |
| Parity buffer | Running sums of the open groups, with journal | m × pack size per size class | Recomputed from the packs |
| Block cache | Decrypted 4 MiB blocks, LRU | default 2 GiB | not needed |
| Versions index | File tree of the newest and most recently opened versions | ~150 B per entry | Engine cache |
| Engine temp | Packs before sending: pack size × (connections + 1) | 128 MiB at 32 MiB × 4 | not needed |

Cold start (new volume, cache deleted): catalog from the Drive folders, parity
bookkeeping from the manifests, then the engine reloads its metadata. The set row
shows "Preparing" with progress.

## 6. Engine parameters

| Parameter | Value | Reason |
|---|---|---|
| Repository format | v2 | Compression |
| `--pack-size` | 32 MiB | Fits the SDK's 40 MiB budget. Packs can get larger ("created pack files may be larger"); the last ones of a run are smaller. Final value from the spike. |
| `-o rest.connections` | 3 (deviation, see §2) | Two packs and one small file at the same time |
| `--stuck-request-timeout` | 60m | The adapter detects stuck transfers |
| `--compression` | auto | Default |
| Parent version | `--parent <ID from DB>` | Independent of hostname and path set. New source folders would otherwise force a complete re-read. |
| Labels | `--host pdb --tag set=<id>` | Stable across container restarts |
| Retention | `forget --group-by ''` | Rules apply to all versions of the set, even when source folders change |
| Paths | relative to `LOCAL_ROOT`, working directory `LOCAL_ROOT` | Needed for `--skip-if-unchanged` |
| `--ignore-inode` | on cifs, smb3, fuse.* and 9p | These filesystems have no stable inodes. Not on NFS, because the flag also ignores ctime. |
| `--skip-if-unchanged` | on | No empty version |
| Excludes, hidden files | from the set settings | Passed as `--exclude` |
| `GOMAXPROCS` | cores − 1, only without a CPU limit | With a CPU limit Go handles it itself |
| Environment | `TMPDIR`, `RESTIC_CACHE_DIR`, `HOME` under `/data/archive/<set>/` | Read-only root |

**Deviation (retention):** the concept filtered `forget` with `--tag set=<id>`. An
imported set (after a lost `/data`, or on another installation) gets a new set ID
while its versions keep the old tag, so the filter would hide every earlier
version. One repository holds exactly one set, so `forget` and `snapshots` run
without a tag filter. New versions are still tagged `set=<id>` as a label.

## 7. Flows

### Backup run

- Check sources: if a source folder is missing, is an empty mountpoint, or more
  files are missing than the Mirror threshold allows, the run ends without a
  version. An unmounted network share can therefore not push out good versions.
- Remove locks of dead runs, check `owner.json`.
- `restic backup --json`. Progress in phases to the UI.
- No change (no `snapshot_id` in the result): the run ends here. No retention, no
  index build.
- Otherwise: upload the intermediate state of the open parity groups as a new
  generation, `forget` by the rules, build the versions index in the background.
- Retention never runs after a failed or skipped run.

### Stop instead of pause

restic cannot pause. Versioned sets therefore have "Stop" instead of "Pause".
Blocks already uploaded are kept. The next run reads the files again but uploads
only what is missing. A version is created only at the end of a run.

A run that waits behind another run can be stopped too. It then does not start:
when its turn comes it records "Stopped before it started" and takes its schedule
slot, so the scheduler does not queue it again at the next tick. **Run** while it
still waits makes it run after all; the scheduler cannot do that.

**Addition (container stop):** the concept did not cover `docker stop`. Next.js
exits at once on SIGTERM, and the restic child was then killed with the container
and left its lock behind. The image sets `NEXT_MANUAL_SIG_HANDLE=1`, and the app
handles SIGTERM itself: every Versioned run is stopped (SIGINT to restic, so it
removes its lock) and the app waits up to 25 s, then exits as Next.js would.
`stop_grace_period: 60s` in the compose file leaves room for that. A backup cut
short this way shows "Interrupted by a restart" and runs again after the start;
its parity is sealed by the next run from the running sums on `/data`. Once the
stop begins, no queued Versioned run starts and the scheduler starts nothing. A
second signal exits at once.

### Maintenance (weekly, at night, yields to backups)

- Verify: `check --read-data-subset n/52`, where n counts up weekly. Every pack is
  read once a year. The structure check runs along; it needs an exclusive lock.
- Clean up: `prune --max-unused 10% --max-repack-size 4G`. Afterwards a job
  compacts the parity groups with the highest share of "retired" packs, limited
  to 4 GiB per week ([section 9](#9-parity-and-repair)).

### Rate limits

If a command fails on a transient error despite the adapter waiting, the run ends
as "Waiting" and restarts after 15 minutes, at most four times. After that the set
shows the error in plain words.

### Restore

- Browse: from the versions index, without the engine and without Proton.
- Download: a single file directly, or a folder as ZIP through `dump --archive zip`.
  `dump` takes only one path. A mixed selection therefore works only through
  "Restore to folder". ZIP compresses with Deflate; for large media folders
  "Restore to folder" is faster.
- Restore to folder: needs the optional writable volume `/restore`. In the default
  configuration the sources are mounted read-only. Target is
  `/restore/<set>/<date-time>/`. Owners are set only if the process may do so. If
  not, the result says so once, not for every file.
- All versions of a file: search in the local engine cache, without a Proton
  request, with the state "Searching versions…".

## 8. Performance

| Action | Proton requests | Target | Why |
|---|---|---|---|
| Click in the versions browser | 0 | < 100 ms | Versions index in SQLite |
| Set row, figures, list of versions | 0 | < 100 ms | From the DB |
| Run without changes, 400,000 files | ≈ 10–15 | ≈ 141 s as today | Only local `stat`. On Drive only create and remove the lock plus finish. One upload costs at least 5 requests. |
| Run with changes, without maintenance | ≈ 20–25 + packs | – | Lock, packs, index, snapshot, parity intermediate state, forget |
| First upload | ≈ 13 requests per 32 MiB | Throughput ≥ file mode | One upload per pack instead of one per photo |
| Restore one file | 2 per 4 MiB block | < 5 s | Seekable stream: one metadata and one data request per block |
| Weekly verify, 1 TB | ≈ 20 GB download | one night | Whole packs through `downloadToStream`, 20 blocks per request |
| Engine RAM (measurement point) | – | < 1 GiB at 1 TB | Index in RAM. Plus about 80 MiB SDK buffer per running pack upload. |

### Rate limits

- The SDK waits on 429 by itself (`Retry-After` or 10 s). After 50 rejections in a
  row or 10 server errors in a row it blocks all requests for 60 seconds.
- One central limit for all Proton calls of the app, with separate slots for pack
  upload, small files, downloads and the UI.
- The upload speed limit from Settings applies in the adapter, not in restic.
- Verify, clean-up and large restores are limited per run and run at night.

### Slow links

With the spool and `--stuck-request-timeout 60m` there is no fixed lower bound for
bandwidth anymore. restic's watchdog would otherwise have aborted every upload of
64 MiB packs below about 1.8 Mbit/s.

## 9. Parity and repair

### Protection layers

| Layer | Protects against |
|---|---|
| Checksums and signatures of Proton | Silently broken blocks on the server |
| MAC per blob, check before upload (restic) | Errors while writing and reading |
| SHA-256 per pack against the name (adapter) | Faulty transfer, wrongly reconstructed packs |
| Drive trash | Accidental deletion, as long as the trash was not emptied |
| Metadata copies under `parity/meta/` | Loss of config, keys/, snapshots |
| Parity over packs | Permanently lost packs |
| Repair in restic | The rest. Then only single files are affected |

### Groups

- Reed-Solomon with k = 16 packs and m = 2 (Standard) or 4 (High) parity files
  per group. Computed in a worker thread in pure JS or WASM, without native
  dependencies.
- Groups stay open across runs, one open group per size class (≤ 8 MiB,
  ≤ 32 MiB, larger). Otherwise a small daily run costs 100–200 % overhead. The
  parity length is that of the longest member.
- A pack enters the parity sum only after Proton confirmed its upload. The data
  comes from the spool, through a journal. An aborted upload that restic sends
  again therefore cannot corrupt the sum.
- At the end of a run the intermediate state of every open group is uploaded as a
  new generation. Young data is protected too.

### Crash safety

- Every parity file starts with a header:
  - format version, group ID, generation;
  - k, m, field and matrix;
  - for every member: slot, pack name (SHA-256) and exact length;
  - a checksum over the header.
- Every sealed generation has a small manifest file under `parity/manifest/`.
- Order of an update:
  1. Upload generation n+1 under new names.
  2. Switch over in the DB.
  3. Only then remove generation n.

  A crash in between always leaves one complete generation.
- Every attempt uses its own name suffix. Uploads of a failed attempt stay
  recorded as leftovers, also when an earlier leftover could not be deleted yet,
  and are deleted by a later run.
- After loss of `/data` the bookkeeping is rebuilt from the manifests.

**Addition (copies under `parity/meta/`):** when restic deletes a version file,
the adapter deletes its copy first. If that fails, restic's DELETE fails too and
the version stays whole (file and copy) until restic deletes it again. So Drive
never holds a copy of a version restic deleted, and a cold start (catalog rebuilt
from Drive, then copies without an original put back) cannot bring a forgotten
version back. A crash between the two deletes leaves a version without its copy,
which only loses that extra copy; the same holds when the copy's delete works and
the version's own delete then fails.

**Addition (unknown blocks):** an upload can reach Drive while the app stops
before it records the block, so restic never learns of it. The weekly maintenance
counts data blocks the catalog does not know and logs the number, but never
deletes them: the app cannot prove that such a block is a leftover. It may belong
to versions made after the copy of `/data` the app runs on, to another
installation that took the set over, or to a second set on the same folder. The
cost is storage only.

### Deleted packs

- When restic deletes a pack, it stays on Drive as "retired" and still counts
  toward its group. That costs not a single Proton request. Taking it out of the
  sum on deletion would instead cost about 300 GB download and 200 GB upload per
  100 GB freed.
- When all members of a group are "retired", the whole group goes to the trash,
  packs and parity.
- A weekly job re-encodes the groups with the highest "retired" share, with a
  budget of 4 GiB. If the "retired" share is above 15 % of the stored data, the
  budget doubles.
- The set row shows this share as "waiting for clean-up".
- Protection switched on (or raised) for a set that already holds data uses the
  same weekly budget: blocks written before the change are grouped at about
  4 GiB per week, new blocks at once. A large set is therefore only fully
  protected after many weeks. Known limit, not changed for 2.0: a larger budget
  means more downloads per night.

### Repair chain

- Moved or renamed: move back by the stored node ID.
- In the trash: find it by the stored node ID (`iterateNodes` and `trashTime`,
  never through a trash listing) and bring it back with `restoreNodes`.
- Permanently gone: recompute from parity. Upload only if the SHA-256 matches the
  name.
- Not reconstructable: a pack that restic reports as broken is first loaded once
  more through `downloadToStream`. If it is still broken: `repair packs` or
  `repair index`, then a backup run. That run uploads missing data again as long
  as the source files still exist. Last, `repair snapshots --forget`, after a
  confirmation in the UI. Its preview (`--dry-run`) produces only text; the parser
  is bound to the engine version and tested.

While a repair is open, retention and clean-up are blocked.

A block that verify called damaged and that reads back damaged again is rebuilt
from parity into a local file first, checked against its name, and only then
replaces the damaged copy on Drive. Without a good rebuilt copy the damaged block
stays: restic may still read the undamaged parts. The user's next step decides:
"upload again" and "forget" both take such blocks like lost ones (hidden from
restic, index rebuilt) and delete them from Drive once the step worked. A rebuilt
copy whose upload failed is kept in the spool and used by the next repair.

A run, a restore or a download that finds a block missing on Drive (after the
chain above), or that Proton reports as damaged on a whole-block read, marks it
and sets "Needs repair". For the rest of that session the adapter answers 404
for it at once, so restic's retries do not download it again. Ranged reads cannot be verified by the adapter; restic
checks every blob it reads, and the weekly verify finds such damage.

## 10. Keys and security

- Per set the app creates a password with 256 bits and stores it in
  `/data/archive/<set>/password` with mode 0600. It is passed on only through
  `RESTIC_PASSWORD_FILE`.
- Recovery file for download: key, key file from `keys/` and `config`, together
  under 1 KB. With it the backup can be opened even if these files are lost on
  Drive.
- Copy on Drive under `key/`, on by default. The data stays end-to-end encrypted by
  Proton. The note in the modal: "Anyone you share this folder with can also open
  the backup."
- "Show recovery key" asks for the web password when one is set. Without a web
  password it asks for the set name and shows the note that anyone with access to
  the page can read the key.
- Copy uses the clipboard where the browser allows it. Over `http://` in the LAN it
  often does not. Then the key is selected in a read-only field and can be copied
  by hand.
- Two writers: `owner.json` carries the installation ID. On import the app asks:
  "Take over this backup? The other installation must stop using it." A foreign ID
  at run start stops the run with "In use".
- Engine output never reaches `lastMessage` or the log unfiltered. Password and
  token appear nowhere.

## 11. Emergency restore without the app

First path: rescue mode in the same image. It needs only the Proton sign-in and
the recovery key or recovery file, and it uses the official SDK:

```bash
docker run --rm -it -p 3005:3005 -v ./restore:/restore \
  ghcr.io/traktuner/docker-proton-drive-backup:latest rescue
# Browser: sign in to Proton, pick the backup folder, upload the recovery file,
# pick a version, restore to /restore.
```

Second path: download `backup data - do not modify/repo` with Proton's official
clients (Drive web download or desktop sync), then run plain restic on the local
copy. Locks are always skipped.

```bash
restic -r ./repo --no-lock snapshots
restic -r ./repo --no-lock restore latest --target ./restored
```

**Deviation (second path):** the concept used rclone's Proton backend
(`rclone serve restic`). rclone signs in with the account password, which hits
Proton's CAPTCHA (code 9001) for the test account, and its backend is unofficial.
The owner dropped it: the second path is now a download with Proton's own apps
plus plain restic, tested offline in CI (`test/archive/emergency.test.ts`). The
README mentions rclone only as "may work but not supported".

## 12. User interface

The existing building blocks apply: Carbon tokens, `pbtn`, `pfield`, toasts,
FilePane, the Settings modal. New is a shared modal component with
`role="dialog"`, `aria-modal`, focus trap, focus return and Escape. All new
dialogs use it; the Settings modal switches to it. The UI is in English.

### 12.1 Creating a set

- Mode tiles: 2 × 2 at every width (Add new, Backup, Mirror, Versioned). The
  description reserves `min-h-[6rem]` so nothing jumps.
- Description of Versioned: "Keeps earlier versions of your files and stores
  identical data only once. Saves space and upload time for many versions or
  duplicates. Files appear on Drive as encrypted data blocks, so you restore them
  with this app."
- Extra fields only for Versioned:
  - Keep versions: "Recommended (7 daily, 4 weekly, 12 monthly, 3 yearly)",
    "Keep every version", "Custom…".
  - Extra protection: Off, Standard, High. Standard is preselected. Text:
    "Standard: any 2 of 16 lost data blocks can be rebuilt. About 13 % more space
    once enough data is stored, more for small backups."
- Hidden for Versioned: "Skip thumbnails". Same as in the other modes: excludes,
  "Include hidden files", ping URL and the quota pre-check.
- "Create backup set" opens the modal "Save your recovery key" for Versioned:
  - Text: "Without this key, nobody can restore this backup, not even you."
  - The key is in a read-only field and is selected on focus.
  - Buttons "Copy" and "Download recovery file", plus the switch "Also keep a copy
    in your Proton Drive", on by default, with the note about sharing.
  - The checkbox "I saved the recovery key." is required; only then "Create set"
    becomes active.
  - Escape and "Cancel" create nothing.
  - Focus starts in the key field and returns to "Create backup set" on close.

### 12.2 Set row

- The mode is in the text line as today: "Versioned · Daily 03:00". No badge.
- Figures: "38 versions · 410 GB stored · 66 % saved", below it when needed
  "12 GB waiting for clean-up".
- Buttons flat as `pbtn pbtn--ghost` like the other sets: Run (during a run Stop),
  Versions, Edit, Verify, Clean up, Delete. No overflow menu and no "Preview" for
  Versioned.
- Run phases with text: Preparing, Scanning, Uploading (bytes, ETA, "1.1 GB
  already stored"), Saving version, Verifying, Cleaning up. A phase change is
  announced once through `aria-live="polite"`.
- Stop has the tooltip "Uploaded data is kept. The next run uploads only what is
  missing." Afterwards the run is "stopped" and no version is created.
- Toasts: "“Server” saved a new version: 1.2 GB new, 98 % unchanged" or
  "“Server”: no changes, no new version".

### States next to the run status

The states appear as a text chip next to the run status, in the `--signal-*`
colors:

| State | Chip | Text in the row |
|---|---|---|
| Never run | – | "No version yet. Run the set to create the first one." |
| Cold cache | Preparing | "Rebuilding local data from Drive… 40 %" |
| All good | Healthy | Figures |
| Verify older than 14 days | Verify due | "Last verified 16 days ago." |
| Rate limit | Waiting | "Proton is limiting requests. The run continues automatically." |
| Storage full | Storage full | "Proton storage is full. Free space or change ‘Keep versions’." |
| Missing data | Needs repair | see 12.6 |
| Foreign installation | In use | "Another installation is using this backup. Take it over under Edit, or stop the other one." |

### 12.3 Versions

- Layout: large modal with the version list on the left and the FilePane tree on
  the right. Each version shows date, time and "+1.2 GB", grouped by month. On a
  phone the version list becomes a select above the tree.
- New in FilePane: a search field "Search in this version" that searches only the
  open version.
- States:
  - "No versions yet."
  - "Preparing the file list for this version… 120,000 of 394,000"
  - "Clean-up is running. Download and restore are available when it finishes."
  - "Preparing download…" with "Cancel"
- Footer: shows the selection, for example "3 files, 1 folder · 2.4 GB".
  - Download only for exactly one file or one folder (ZIP). With a mixed selection
    it says "Select one file or one folder to download.". Folders over 2 GB get
    the hint to prefer "Restore to folder".
  - "Restore to folder…" is greyed out without a `/restore` volume, with the hint
    "Add a /restore volume to restore into a folder. Download works without it."
- Conflicts on restore: existing files in the target folder are kept by default;
  the new ones get a suffix ("Keep both"). "Replace existing files" needs a second
  confirmation with the number of files.
- Flow: the restore runs as its own run in the set row. At the end a toast with the
  action "Open folder" appears. For this `toast()` gets an optional
  `action: { label, href }`.
- Versions of a file: a file row offers "Versions of this file", with the state
  "Searching versions…".

### 12.4 Edit

- Keep versions and Extra protection as at creation. Parity changes apply to new
  data at once; existing data follows at the next clean-up. The dialog says so.
- "Clean up and verify": day and time, default Sunday 03:00. Verify share in plain
  words: "All data is read once every 52 weeks (about 20 GB per week)."
- Advanced, collapsed:
  - "Source is a network share", filled in automatically with "detected: cifs";
  - "Local cache size";
  - "Show recovery key", with the conditions from [section 10](#10-keys-and-security);
  - "Download recovery file".

### 12.5 Delete and import

- Delete is a dialog with two options and one confirm button:
  - "Remove from this app": the text says "You need the recovery key to use this
    backup again." If there is no key copy on Drive, a confirmation checkbox is
    required.
  - "Delete the backup and all versions": the set name must be typed, the button
    is called "Delete backup", and everything goes to the trash.

  Today the app deletes inline with "Delete? Yes / No". That is not enough for
  Versioned.
- Import: "Import existing versioned backup" under Import. The app asks for the
  folder and for the recovery key or recovery file. If the key does not fit:
  "This recovery key does not match the backup." Then the cold start with
  "Preparing" follows.
- Config export: Versioned sets are listed under `versionedSets`, without key.
  Older importers ignore the field.

### 12.6 Repair

- "1 data block was in the Drive trash and has been restored automatically."
  (info only)
- "2 data blocks are missing on Drive. They can be rebuilt from the extra
  protection. No files are lost yet." Button "Repair".
- "3 data blocks cannot be rebuilt. 14 files in 6 versions are affected." Button
  "Review". It opens the affected files per version and the steps as buttons in
  order: "Re-upload from source", then "Remove unreadable files from old
  versions".
- During a repair, Clean up and Keep versions are blocked, with the reason on the
  button.
- Error messages come from a mapping table for exit codes (3, 10, 11, 12, 130) and
  known errors. For anything unknown: "The backup engine stopped with an error.
  Details are in the diagnostics export."

### 12.7 Settings → System

Block "Versioned backups": size of the local cache, "Clear cache" with the note
that the next run rebuilds it, and "Backup engine 0.20.0" without product name.

## 13. Database and rollback

Today the app turns every unknown mode into "Add new" (`db.ts:331`, also the API
and the config import). On a rollback to 1.1.0 the scheduler would otherwise
upload the sources 1:1 into the Versioned folder. Therefore:

- Versioned sets live in their own table `archive_sets`, never in `backup_sets`.
- `SCHEMA_VERSION` 4 only creates new tables:
  - `archive_sets`
  - `archive_files` (catalog)
  - `archive_locks`
  - `archive_versions`
  - `archive_tree`
  - `archive_stripes`
  - `archive_stripe_members`
  - `archive_runs`
- The API for the set list merges both tables.
- The upgrade test checks two things: an older image sees no Versioned set and
  runs none. And the file sets are unchanged after the upgrade.

## 14. Operations and tests

- Tests in CI: the real restic binary against the adapter and the fake Drive. The
  fake (`test/fake-drive.ts`) still needs:
  - range downloads;
  - restore from the trash;
  - permanent deletion;
  - events;
  - simulated 429.
- Failure cases as tests:
  - crash in the middle of a pack upload, in the middle of a parity generation and
    in the middle of a prune;
  - two packs of one group permanently deleted;
  - container restart with an orphaned lock;
  - unmounted source;
  - cold start without `/data`.
- Diagnostics export: engine version, last exit codes, catalog counters, parity
  state, 429 counter, without keys and without file names.
- Image: about 25 MB more. Renovate regex manager on restic's GitHub releases,
  checksum in the Dockerfile, license notice.
- Docs: README sections "Versioned backups" (names restic) and "Restore without
  the app", compose example with `/restore` and `stop_grace_period`.

## 15. Spike measurements

| Question | Measurement | If it turns out badly | Result |
|---|---|---|---|
| Throughput at 16, 32 and 64 MiB | 50 GB against a test account, compared with the file mode | Adjust the pack size | 2 GB each, host uplink ≈ 5 MB/s: 16 MiB 2.9 MB/s (1,579 requests), 32 MiB 4.0 MB/s (1,162), 64 MiB 4.3 MB/s (939), file mode 4.9 MB/s (786), 32 MiB with two parallel uploads 5.0 MB/s (1,124). **32 MiB stays, with two pack uploads at a time.** 50 GB run: see the PR |
| Engine RAM | 400,000 files, extrapolated to 1 TB | Document the minimum RAM | 400,000 files (1.1 GB): engine peak 330 MiB on the first run, 204 MiB on a run without changes (13 s, 12 requests). 2 GB in 67 packs: ≈ 300 MiB. The index grows with the number of blobs; 1 TB of ordinary data (≈ 1 M blobs) stays well under 1 GiB. App peak during uploads with two pack slots: ≈ 570 MiB |
| Does the trash count toward the quota and the folder limit? | `usedSpace` before and after moving to the trash | Shorter period, dissolve groups faster | **Yes for the quota**: `usedSpace` stays after trashing and drops after the permanent delete. The adapter always deletes permanently; retired packs count until compaction (§9) |
| Small-file path in the SDK | Count requests per upload of a small file | Adjust the budget in section 8 | Normal path 5–6 requests, ≈ 1.6 s. With the SDK's small-file upload (on since this release, §8): 1 request, ≈ 1.0 s for files under 128 KiB. A run without changes: **12 requests, 5 s** |
| Emergency path through rclone | Play it through with a real backup | Document only the rescue mode | Dropped by the owner (CAPTCHA 9001 on password login); replaced by "download `repo` with Proton's apps + restic", tested offline |
| Rate limits during verify and clean-up | Log the 429 counter | Throttle harder | Full verify of 2 GB plus clean-up: 77 s, 824 requests, **0 × 429**; no backup run in the spike saw a 429 either |
| Sort order in the Proton web app and the apps | Look at it | No action needed; the layout does not depend on it | Done (owner, web app): folders first, warning file second; layout stays |
| 50 GB first run and a run without changes | 50 GB of mixed data against the test account | Throttle, smaller packs, more RAM | First run: 54 GB new in 11,823 s (**4.5 MB/s**), 28,656 requests, **0 × 429**, 1,568 files in the repository, engine peak 346 MiB, **app peak 748 MiB** (two pack slots plus the SDK buffers: give the container at least 1 GiB). Run without changes: 5 s, 12 requests, engine 80 MiB, app 110 MiB |
| Check on Drive (feature C), cost per 1,000 files | Upload 1,000 files, run Quick and Full; then the app's own walk with 1, 2, 4 and 8 items at a time | Document the duration; parallel only if clean | SDK walk (`verifyNodeTree`): Quick 1,057 s / 3,104 requests, Full 1,054 s / 4,104 requests, ≈ 1 s per file at both levels. A hang of Quick after 5 files (SDK stream never closed) was fixed by bundle patch 10. The app's own walk (patch 11, background job with checkpoints) on 1,011 items, Quick: 1 at a time 743 s, 2: 380 s, **4: 182 s (0.18 s per item, the default)**, 8: 145 s; ≈ 3,100 requests each, **0 × 429 and 0 × 5xx** in every run. The job end to end (3 folders and 4 items at a time): Quick 185 s / 3,087 requests, Full 176 s / 4,086 requests. Stopped like a container stop at 313 of 1,012 items and continued: complete, ok, 3,106 requests (19 more than without the stop). A set with 394,000 files: ≈ 20 h instead of ≈ 4.5 days |
| "On Drive" size (feature D) on a huge tree | Production, set with 394,086 files | Never in a run's way | `calculate-descendents-size` timed out twice at the SDK's 30 s (run 89, 2.0.0 preview). Now: one request with a 5-minute timeout, a 6-minute deadline on the whole call, back-off after failures (1 h, then 12 h doubling to 7 days; nothing is written for a set deleted meanwhile), at most daily for trees that took over 20 s, and the scheduler no longer waits for it |
| Moved folder (feature E), 100 files in Mirror | Rename a folder of 100 files, then the same with move detection off | Keep upload-again as the only path | Server-side: 8 s, 20 requests, nothing uploaded. Upload again (`PDB_DETECT_MOVES=0`): 130 s, 517 requests |

## 16. Phases

### Phase 0: Spike

Engine with adapter, spool and catalog against a test account. Everything from
[section 15](#15-spike-measurements) is measured.

Done when: every measurement point is filled, a run with 50 GB completes without
abort, a run without changes needs at most 15 requests, and the owner has decided
to continue.

### Phase 1: Versioned without parity

Own tables, creation with the recovery key modal, run with phases and Stop,
source guard, retention, verify, clean-up, lock handling, warning file,
`owner.json`, download of a file or a folder, rescue mode.

Done when:

- the upgrade test and the smoke matrix are green;
- the rollback test shows that an older image does not run Versioned sets;
- a backup is fully readable with the recovery file after `/data` was deleted;
- a container restart in the middle of a run does not block the next run.

### Phase 2: Versions browser and restore

Versions index, search, restore to a folder (`/restore`), versions of a file,
toast actions, shared modal.

Done when:

- clicks in the browser cause no Proton request, measured with the request
  counter;
- a restore of 5,000 files is complete and byte-identical;
- all states from 12.3 work with the keyboard and on a phone.

### Phase 3: Parity and repair

Groups per size class, header, generations, manifests, "retired" packs,
compaction, repair chain, repair dialog.

Done when:

- any two packs of a group are permanently deleted and restored without data loss;
- a crash in every phase of a parity update leaves a valid generation;
- the bookkeeping comes back from the manifests after loss of `/data`.

### Phase 4: Hardening

Long-running test over four weeks with daily runs, weekly maintenance and
simulated 429 waves. Plus docs and diagnostics export.

Done when:

- no run fails without a plain-words message;
- the "retired" share stays below 15 %;
- every pack was verified at least once, through a shortened rotation in the test.
