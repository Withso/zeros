# Drive on a machine

The Node client is used only by the local room tests. The desktop imports
the shared folder operations through their own entry points. Importing the
folder code starts no watchers, opens no database and makes no connection.

Create one `DriveMachine` with a server-issued ticket, the HTTPS origin,
a private state directory outside the synced folders and a list of
`{drive, root, key}` placements. Local tests use loopback HTTP. Use a
stable, unique key within a Drive whenever it has several placements.
Preserve the keys and state directory when copying a machine. Never run
two processes against the same state directory. Issue a new machine ticket
to a clone. The room replaces an existing connection for the same machine.

- `start()` opens one connection per Drive. On a new list it asks for
  MEMORY.md and AGENTS.md first. Folder publication continues after the
  initial list is available. `list(drive)` returns metadata.
- `fetch(drive, path)` requests a file explicitly. The automatic threshold
  is 1,000,000 bytes. Removing a larger copy evicts it locally.
- `pending` counts journaled operations. `refused(drive)` gives local
  path errors. The optional report callback signals a full Drive once
  while that condition lasts. An open connection alone means no work.
- `renew(ticket)` replaces the grant. `renew(null)` or a removal stops
  further work, leaving the directory intact. `stop()` closes the state
  databases. The owner supplies a fresh client on a later opening.

The journal commits each observed edit with its UUID, base and bytes before
transmission. A receipt advances the next edit on that path. A page commits
the latest heads and cursor together. On restart the client compares these
heads with disk, so unavailable downloads remain recoverable. Only verified
copies can initiate a deletion. A missing root invalidates that evidence.
Publication records the staged inode before rename and verifies it and the
hash on recovery. On a Mac a new file is a clone of the staged one, because
nothing tells there of the deletion of a file that had a second name. A
clone's own inode is recorded as soon as it is there. Folder watches are
hints. The initial walk, reconnect and ten-minute walk cover missed events.
Edits overwritten between observations cannot be reconstructed by a filesystem
watcher.

A started cloud machine puts its real home folder in the place of the one it
showed while loading. No event tells of it, and every watch stays on the old
folder. So on Linux a look at each top folder every three seconds compares
its device and number with the watched one. A Mac looks every 30 seconds:
with Bun, nothing tells there when the folder itself is removed. Another
folder gets a full walk. A file missing in it was never deleted there and
comes back. An unsent save is written into it. In the first hour an older
version is no edit. Until that walk is over, nothing in it counts as an edit
or a deletion.

One-second batches slow to ten seconds above 200 saves in a rolling minute
or on the room's signal. With eight simulated machines making 1,000 writes
per minute, the 100-save threshold produced 9.78 s p95. At 200 it was 1.21 s.

## Local checks

Run `pnpm test:git apps/drive-rooms` from the repository root. The longer
checks use `pnpm exec tsx apps/drive-rooms/load/<script>` with local workerd
and temporary directories. They require no deployed room or credentials.

| Script | What it measures |
| --- | --- |
| machine.ts | Two opening files and the list of 100,000 files |
| machine-faults.ts | 500 process kills, 20 writers, every mark in room history exactly once |
| machine-races.ts | 1,000 overlapping local and remote edits |
| machine-latency.ts | Visibility of 100 writes in another folder |
| machine-idle.ts | Ten idle Drives for ten minutes, socket sends, process CPU and RSS including the Node test harness |
