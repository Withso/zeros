# Drive rooms in local workerd

This package has no deployment configuration. The tests bind Miniflare to loopback,
make a fresh signing key, and remove the SQLite directory after each run. The
desktop and cloud runtimes do not connect to it.

From the repository root, run `pnpm test:git apps/drive-rooms` for the shared rules,
room tests and 30-second simulation. Run `pnpm exec tsx apps/drive-rooms/load/manual.ts`
for two five-minute workloads followed by fault injection and cold starts. Pass
the duration in seconds and a speed of 1 or 10 to run just one workload. Allow
extra time to drain outstanding work, compare folders and expire old versions.

## Connection

The front Worker and the room both check the signed grant on a WebSocket
upgrade for `/<drive>`. The grant covers its machine, allowed Drives, write
permission, organization and person status, and expiry. No key means no
admission. The only public entry point is the WebSocket. A trusted binding can
revoke a machine or call `resetAfterRestore` before resuming admission after
a database rollback. An ordinary runtime replacement preserves the sign.

Frames carry `v: 1` and a `type`. One frame holds at most 256 entries and
1,000,000 UTF-8 bytes. Bare ping and pong are the hibernation exception.

| Request | Result |
| --- | --- |
| hello with counter and sign | welcome with counter, sign, limits and compare |
| save with entries | answers in order, current counter and gatherMs |
| start with the original entries and their requested base text or null | answers |
| got with the applied page counter | the next available changes page |
| list with optional bin and after | files with inline texts, counter and next |
| history with fileId and optional before | versions and next |
| read with path or versionId | version and text |
| renew with a fresh grant for the same machine | renewed or close |

A machine that must compare lists from scratch records the initial welcome
counter, walks the pages, then sends hello again with that counter and the new
sign. Changes during the walk then arrive through the normal stream. A cursor
is a high-water mark over newest files. Earlier versions superseded in the
same interval remain in history. Only acknowledge a page after applying it.

Each save, addition, deletion or restore gets a fresh UUID. Keep the UUID and
the original operation on retry. A need result asks for the missing starting
version. A null start preserves competing files when that text is unavailable.
Only refusal codes cross the wire. Use the welcome limits for display.

## What the load numbers cover

The seeded agents use real local sockets. A shared initial snapshot models
machines already synchronized at the same counter. Each machine keeps its
own map and pending queue. Successive edits to one file on a machine use
the preceding receipt as their base. Different machines race. The comparison
checks every final path, version and byte, and the entire SQL counter sequence.
It counts each original input or appended fragment by its UUID and mark.
A merged output or a copy of the previous head created by conflict resolution
is derived data and reported separately from incoming saves.

Timing includes client gathering, delivery and catch-up. The script records
the workerd process RSS on Linux, a periodic room round trip, the slowest
save response and the generator event loop delay. Process RSS includes the
runtime and its SQLite cache. It cannot measure the heap of an isolated room.
Service counts model cached ticket issuance and one organization size report
per five minutes. The future service's internal database queries are unknown.

Clock jumps, rollback and disconnect cases use a separate room, outside
the latency sample. The test harness alone can seed tables, inspect original
fragments, advance the save clock and restore a saved database. The cold list
uses 100,000 small notes. No public network latency, external storage or
desktop file I/O is included.
