# Drive rooms in local workerd

This package has no deployment configuration. The tests bind Miniflare to loopback,
make a fresh signing key, and remove the SQLite directory after each run. The
desktop and cloud runtimes do not connect to it. The local
[folder client](../../packages/drive-machine/README.md) runs against the same harness.

From the repository root, run `pnpm test:git apps/drive-rooms` for the shared rules,
room tests and 30-second simulation. Run `pnpm exec tsx apps/drive-rooms/load/manual.ts`
for two five-minute workloads followed by fault injection and cold starts. Pass
the duration in seconds and a speed of 1 or 10 to run just one workload. Allow
extra time to drain outstanding work, compare folders and expire old versions.

## Connection

The front Worker and the room both check the signed grant on a WebSocket
upgrade for `/<drive>`. A desktop session requests one hour of access from
`POST /v1/drive/ticket`. A Cloud boot uses `POST /v2/cloud/worker/drive/ticket`
for its own project. The body names up to 100 projects with a kind of
`project`, `private` or `both`. Only the server can choose the person.
Each grant covers the machine, revision, expiry and the organization,
storage limit and shared rules for each Drive. No machine receives person
authority. The issuer and removal worker stay off without `DRIVE_SIGNING_KEY`.
When configured, the issuer also needs `DRIVE_ROOM_ORIGIN` and the room
needs the corresponding Ed25519 public key in `TICKET_KEY`.

`POST /revoke` accepts only a separately signed removal. A machine ticket
cannot authorize it. Each room closes sockets through the removed revision
and checks that bound at admission and renewal. A trusted binding calls
`resetAfterRestore` before resuming admission after a database rollback.
An ordinary runtime replacement preserves the sign.

Frames carry `v: 1` and a `type`. One frame holds at most 256 entries and
1,000,000 UTF-8 bytes. Bare ping and pong are the hibernation exception.

| Request | Result |
| --- | --- |
| hello with counter and sign | welcome with counter, sign, limits and compare |
| save with entries | answers in order, current counter and gatherMs |
| start with the original entries and their requested base text or null | answers |
| got with the applied page counter | the next available changes page |
| list with optional bin and after | files with optional inline text, counter and next |
| history with fileId and optional before | versions and next |
| read with path or versionId | version and optional inline text |
| renew with a fresh grant for the same machine | renewed or close |

A machine that must compare lists from scratch records the initial welcome
counter, walks the pages, then sends hello again with that counter and the new
sign. Changes during the walk then arrive through the normal stream. A cursor
is a high-water mark over newest files. Earlier versions superseded in the
same interval remain in history. Acknowledge a page after durably recording
its entries and cursor together. A machine can then recover unfinished
downloads from its list without blocking later pages on object storage.

For inline files, use `text` for lossless UTF-8 including any leading BOM.
A save, missing base, read or list entry may instead carry `base64` for
arbitrary bytes. Size, key checks and SHA-256 apply to the decoded bytes.

Each save, addition, deletion or restore gets a fresh UUID. Keep the UUID and
the original operation on retry. A need result asks for the missing starting
version. A null start preserves competing files when that text is unavailable.
Only refusal codes cross the wire. Use the welcome limits for display.

## Files above 64 KiB

The local harness binds a private Miniflare bucket as `FILES`. Every transfer
uses the ticket in the Authorization header. No bucket URL or account
credentials go to a machine. The welcome limits give the maximum file size
in bytes (100,000,000), text merge limit (1,000,000) and inline limit
(65,536). Without the binding only inline saves are available.

1. Send an ordinary `save` entry with operation `save`, path, base, saveId,
   bytes and lowercase hex sha256. Omit text. The room applies the same
   name, writer and organization rules as for an inline save. It persists
   a reservation for growth, separate from actual usage, until the earlier
   of ten minutes or ticket expiry. Each Drive can hold 256 pending saves.
   A retry of the same upload takes over immediately. Another machine
   waits at most two seconds before trying to store the same content.
   If the reservation expires during transfer, ask again with the same
   saveId. If the bytes landed, the next PUT can reuse the checked object.
2. For a result of `upload`, PUT the raw bytes to
   `/<drive>/upload/<upload>` with the exact Content-Length and the same
   ticket. The Worker checks the reservation and scans for keys while
   streaming into R2. A single conditional PUT checks SHA-256. The key is
   `<drive>/<sha256>`. Concurrent writers of the same object share that PUT.
3. The PUT returns the save answer. The room rechecks authority, current
   head and actual growth before committing. A text merge or append can
   fetch inputs and create an output in R2. Each wait ends with a fresh
   decision. A missing response is ambiguous. Retry from step 1 with the
   same saveId and original inputs. Back off on 503 or `unavailable`.
   Expiry releases space even after a restart. A complete but unreferenced
   object stays private until reuse or collection.
4. A live entry above the inline limit in changes, list or read needs
   `GET /<drive>/content/<versionId>`. Use a single bytes range for a
   partial read. The room checks the retained version and revocation.
   Responses are downloads with no sniffing, caching or active content.
   Verify the full digest before publishing a file or recording a local copy.

### Object operations

A fresh upload costs one HEAD and one PUT. Each follower or retry after the
object landed needs one HEAD. Replaying an existing receipt takes no object
operation. A range or full download costs one GET. A three-way merge
reads at most three distinct large inputs per attempt and writes one new
large output if needed. A changed head can require another read and write.
An append over the threshold reads its large base and writes the new
snapshot. Copying a retained object into history or restoring it reuses
its reference. The room inventories uploaded objects during cleanup.

Run `pnpm exec tsx apps/drive-rooms/load/large.ts` for the exact boundary
and the 50-machine burst. A local run verified the 100 MB digest, then
50 distinct saves of the same 20 MB produced one object. The longest
small save during the burst took 219 ms.

`pnpm exec tsx apps/drive-rooms/load/parallel.ts 60 1 --large` used the
grown room below, 50 machines, 1,000 agents, a restart and ten 100,000-byte
uploads. All 49,000 observations arrived, including the large bytes.
Delivery took 1.285 s at p95 and 2.112 s at p99. The run counted 4,020
Drive SQL writes including reservation inserts and deletes, 21 Drive key
writes and 61 organization writes, or 4.102 per version. These local counts
exclude seeding and the final audit. Hosted limits and latency remain untested.

## Packing and cleanup

The room first applies the ordinary history and bin rules. It packs surviving
inline texts at least a day old. Above 5 GB in SQLite, writes can bring the
next pass forward, at most once in six hours. This avoids repeated scans
even when SQLite keeps freed pages for reuse. A pass visits 128 live heads
at a time in list order, then walks older versions by file. Each immutable
object at `<drive>/packs/<sha256>` contains up to 128 complete texts and
2 MiB including a format byte. The room reads the whole pack back and checks
its length and SHA-256 before replacing local bytes in one transaction.
Unpacked additions retain a local base. A single unchanged text can keep
a whole pack alive for years. Repacking sparse packs is future work.

The room returns `packed: true` in place of `text` on a packed file in
`list` and `changes`, or alongside `version` in a `read` reply. These
requests make no bucket calls. While R2 is down, keep the pending reads
and continue with local texts and unrelated saves. Merges and additions
that need a packed base can return `unavailable`.

To read these texts, POST a JSON array of up to 256 version IDs with a
known Content-Length to `/<drive>/texts`, using the same Bearer ticket.
Limit the sum of version sizes to 2 MiB. The front Worker asks the room
once to authorize the entire batch and locate its slices, then fetches
up to four packs at a time. A successful response is an attachment with
the exact file bytes concatenated in request order. Split at the sizes
from the list and check each digest. An empty text uses zero bytes. On
413 split the batch, on 503 retry later, and on 404 recheck the grant and
refresh the list. No pack address or unrequested bytes go to a machine.

| Operation | Local R2 request count on success |
| --- | --- |
| New inline version, before packing | None |
| Pack of N texts | One conditional PUT and one verification GET, or 1/N of each per text. An existing pack adds a HEAD. |
| Read one packed text or use it in a merge | One range GET per nonempty input |
| List, changes or read metadata | None |
| POST to read packed texts | At most one GET per distinct pack in the request |
| Copy a retained range on delete or restore | None |
| Nightly inventory | One LIST per page of up to 128 objects, including an initial LIST for an empty prefix. No per-object HEAD or GET. |
| Collection | One bulk DELETE per group of up to 128 selected keys |

Retries add the operations they repeat. At R2 Standard request prices,
a million PUTs or LISTs cost $4.50, a million GETs or HEADs cost $0.36,
and deletes are free. For example, 1,000 small texts in eight new packs
and a single inventory page use nine class A and eight class B requests.
These are request counts, excluding storage and the free allowance.

An inventory checks the whole Drive prefix against **all** retained versions
and pending uploads. It marks unreferenced contents, including abandoned
uploads and packs whose last version expired. Reuse cancels a mark. Only a
later complete inventory more than seven days and one hour after marking
can delete an object. The extra hour allows for recovery time uncertainty.
Each night the room can remove up to 5% of all recognized objects
(rounded down), or 20 if that is more. If more than a quarter become
**newly** unused in one inventory of at least 20 objects, the room logs
the counts and pauses deletion for seven days. Waiting objects do not
retrigger the pause. Each candidate is checked again before deletion.
The room durably reserves the names before sending DELETE. A competing
save gets `unavailable` until success, or for ten minutes after an
uncertain result. Bucket failures log once and retry after one minute,
doubling to one hour. Ordinary local history expiry continues independently.

**After restoring SQLite, wait ten minutes before reopening the room**
to allow any outstanding deletes to finish. Call `resetAfterRestore` before admission.
It discards the old marks, inventory cursor and outstanding grants, rotates
the comparison sign and schedules a fresh pass. R2 stays in place. The
local rollback test restores the room tables and accounting snapshot
while retaining the same bucket. Hosted point-in-time recovery is untested.

Run `pnpm exec tsx apps/drive-rooms/load/packed.ts` on Linux for a cold
local read of 100,000 distinct short texts. With a 20 ms delay on every
bucket GET and up to six batches in flight, 391 pages and 782 GETs took
7.38 seconds including byte comparisons. After a fresh restart, 64 peers
connecting and requesting their first changes and list pages together
added 48.34 MiB at peak. This is the increase in local workerd process
RSS, including runtime overhead. It does not measure a hosted isolate.

## Permanent removal

Once per UTC day, one server worker checks the bin. It claims a project's
Drive and current members' private Drives after 30 days. Private Drives of
former members stay in the bin. Both paths that permanently delete an
organization leave its Drive addresses in the same durable queue.

The worker remembers which addresses were due last night, including
those whose organization is gone. When more than a quarter of all Drives
are newly due and there are at least 20 Drives, it logs the counts once
and pauses for seven nights. Arrivals during the pause join the queue
without extending it. The nightly limit is the larger of 20 and five
percent rounded down, including retries. Each attempt goes to the back
of the queue. A restore that wins the row lock cancels removal. After the
claim commits, a restore is refused.

The server signs each step separately for `POST /empty`. First the room
persists a permanent closure marker and disconnects its machines. Then the
front Worker clears only `<drive>/`. After checking the prefix again, it
releases the organization's reservation. The room calls `deleteAll()` and
writes the marker back before yielding. The server removes the Drive row
and job together. Lost replies repeat the same step next night. If the
worker finds an open room it goes back to closing it. A closed address
rejects tickets even after restart.

No bucket requests are added per version or for Drives outside that night's
batch. Each selected Drive needs one LIST per page of up to 500 objects
(at least one), one batch DELETE per nonempty page, and one final LIST.
Retries start listing at the beginning of the remaining prefix. One day
later every emptied Drive costs one more LIST for late uploads, merges or
packs. A nonempty page needs a batch DELETE and any further pages need
another pass. No content GET or PUT is needed.

## Storage limits

The private `ORGANIZATIONS` binding selects an organization from the verified
ticket. Its room accounts for the full space granted to each Drive, including
unused space. A Drive can grow within its reservation without another call.
An edit to an existing text may use the additional five percent, including
a conflict copy with a verified base. The text exception ends at 1 MB. On `full` or `unavailable`,
**keep the file on the originating computer** and keep its pending save.
Retry `unavailable` with backoff and `full` when space is available. Reuse
the save ID. Neither refusal consumes a receipt.

Each Drive counts live heads. A batch that shrinks a Drive returns space
immediately. Otherwise the Drive settles after a minute and recounts the
next day. A project entering or leaving the bin queues a separate signed
`POST /space` through the removal worker, even with no active grant.
The room closes prior connections before releasing its reservation.
Restore waits for space to charge its live heads before accepting writers.

During cleanup each Drive reports the surviving history bytes counted in
the bounded sweep. History shares a quarter of the plan. Small histories
keep their bytes and the larger histories split what remains. A Drive
over its share trims the oldest eligible versions first. Existing bulk
deletion protections still apply.

The organization reports changed Drives at most once every five minutes
and refreshes the full snapshot daily. The server records known Drives
in one statement and names unknown IDs for removal. HTTP 410 pauses reports
until a newer ticket proves the organization is active again. The next
report includes all Drives. Other failures, including missing settings,
back off from five minutes to one hour. The room needs
`USAGE_URL` for the server's `POST /drive/usage` route and `USAGE_KEY`, the
base64url HMAC-SHA256 of `drive-usage-key-v1` under the server signing seed.
Only the server holds the seed. Tests use disposable local keys and a local
receiver. There is no deployment configuration.

## Eight real folders on one Linux machine

Run these from the repository root. They use only loopback, local workerd
and temporary files. Run one measurement at a time for latency comparisons.

```sh
pnpm exec tsx apps/drive-rooms/load/folders.ts short
pnpm exec tsx apps/drive-rooms/load/folders.ts normal
pnpm exec tsx apps/drive-rooms/load/folders.ts fast
pnpm exec tsx apps/drive-rooms/load/folders.ts rehearsal
pnpm exec tsx apps/drive-rooms/load/folders.ts soak
```

Eight child processes run the Cloud worker's Drive class, each with its own
workspace, journal and watchers. The parent simulates 1,000 agents and the
ticket issuer. The normal and tenfold runs each write for five minutes after
loading 10,000 files, a million versions and two million saved answers. Every
round creates a new report per writer. This avoids counting overwritten edits
that no watcher could see as separate saves. Five agents edit each shared
path. Log additions use the worker tool with a retry ID. Large files use the
100,000-byte upload path. Agents start in aligned one-second batches.

The observer reads files on publication. A latency percentile includes seven
other disks per edit, with missed observations counted as infinite. A newer
file can already have replaced a mark when the observer reads it. A separate
audit checks each input mark exactly once in version history, ignores derived
merges and copies, and checks the counter sequence. The final comparison
hashes every visible file on every disk against the room's list. Room RSS
includes workerd and SQLite. The room probe measures round trips. The
process counters exclude cold start and include commands and reconnects.

The rehearsal compresses the faults and starts with 100 files. The soak
lasts 30 minutes after the initial 10,000 files. It cuts a loopback link
for five minutes, suspends a process for ten, simulates a 25-hour absence
with clock skew and an expired ticket, interrupts saves on both sides of
commit, copies a machine and revokes the copy, fails object reads and
replaces the local runtime on the same storage. Separate Drives in that
runtime isolate a one-hour snapshot rollback and a full organization.
The socket controls also exercise a burst of 20 readers with one stalled.
The soak includes offline time and delivery of backlogs in its percentiles.

### Results on one eight-core Linux host

The normal run used the joined worker. The tenfold and fault runs used
the worker before the empty-folder cleanup change. All three used real
files in eight processes. The timing gate applies at normal speed. The
fault run kept counting while machines were offline, including ten real
minutes between SIGSTOP and SIGCONT. Other test suites shared this host
during parts of the fault and stress runs.

| Measurement | Normal | Tenfold | With faults |
| --- | ---: | ---: | ---: |
| Minutes writing | 5 | 5 | 30 |
| Unique input marks | 5,000 | 50,000 | 30,000 |
| Missing or doubled marks, counter gaps, disk mismatches | 0 | 0 | 0 |
| Files matched per disk | 14,585 | 58,000 | 37,608 |
| Observations out of seven per mark | 34,998 | 349,998 | 209,322 |
| Delivery p95 / p99 in seconds | 1.26 / 2.27 | 37.57 / 43.09 | 195.15 / 517.15 |
| Seconds to resume all eight without a new list | 1.61 | No restart | 2.50 |
| Ticket requests / organization reports | 8 / 1 | 8 / 1 | 16 / 5 |
| Rows written per version during measurement | 4.89 | 4.81 | 4.75 |
| Highest sampled client RSS in MiB | 190 | 257 | 279 |
| CPU seconds across the clients | 163 | 983 | 965 |
| Peak local workerd RSS in MiB | 353 | 426 | 367 |
| Local workerd CPU seconds | 9.4 | 95 | 54 |
| Slowest room probe in ms | 68 | 1,844 | 74 |

The normal run met both latency goals. It made 1,782 client requests
over the sockets after startup, plus one-way acknowledgments. The room
made 15 internal reservation calls. Counts exclude the final audit and
future cleanup. The rate at tenfold load is
1,250 edits per machine per minute on average. The client gathers for
ten seconds above 200, and the room admits 1,200 save entries per socket
per minute. Allow 39 seconds here after the last burst for delivery and
the stability check. The tenfold result leaves little headroom. Process
RSS includes the local runtime and caches, so it cannot establish a
deployed isolate's memory use.

A separate cold start with 100,000 files took 0.55 seconds to read both
opening files and 7.38 seconds for the list. All 1,000 idle rooms had no
timer or alarm. These measurements exclude internet latency.

## What the socket-only load numbers cover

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
per five minutes. One business statement serves an ordinary ticket renewal and one serves a size report. Authentication and the removal worker are separate.

Clock jumps, rollback and disconnect cases use a separate room, outside
the latency sample. The test harness alone can seed tables, inspect original
fragments, advance the save clock and restore a saved database. The cold list
uses 100,000 small notes. No public network latency, external storage or
desktop file I/O is included.

## Populated room measurements

Run `pnpm exec tsx apps/drive-rooms/load/measure.ts` on a local machine. The
test fixture writes two million receipts and one million versions directly
into an isolated database. Each of 10,000 files starts with 100 small
versions. Each receipt page uses the real binary encoding with 900 uniformly
spaced keys. The space figure includes SQLite overhead. The separate receipt
test exercises splits and a common UUID prefix through the normal write path.

The timer for startup starts after replacement of the local runtime and
includes the first call into the room. A real save dated 29 days earlier
is repeated after that replacement. Row counts come from SQL cursors.
The cleanup measurement includes one page of versions and four pages of
receipts. The trim measurement starts at the deletion pass with a cutoff
that forces real deletions. The room tests exercise both passes end to end.

Run the two five-minute tests separately on Linux.

```sh
pnpm exec tsx apps/drive-rooms/load/parallel.ts 300 1
pnpm exec tsx apps/drive-rooms/load/parallel.ts 300 10
```

Both commands use loopback WebSockets to Miniflare. Add `fresh` for a
comparison without the extra history. Four Node processes each run 16
machines. Each machine has its own clock for gathering outstanding saves.
At normal speed the controller replaces the runtime halfway through the
test. The rush keeps the room running and checks catch-up after the last
batch. A missing peer observation remains in the percentile denominator.
The final comparison checks each folder against its peers and a digest of
the room's complete list. The save audit starts at the initial counter.

The output separates client and controller CPU time from workerd CPU time
measured with Linux process counters. Inbound messages include hello, save
packages, explicit reads and acknowledgements. Hourly figures scale the
timed traffic and allow one hello per machine. The initial list, audit,
comparison and later expiry are outside those counts. Lifetime write costs
including cleanup are checked separately in the room tests. The 1,200 saves
per minute per machine allow a full first upload of 10,000 files in just
over eight minutes at a steady rate. Revisit this limit for DC-6.

### Reading the counters

The measurement command also uploads 10,000 small files in 64 packages to
an empty room using the normal save path. This is separate from the direct
seed and the timed run. It counts SQL work, without a fleet-wide download
or an idle period waiting for retention.

By default the clients keep the aligned schedule, including when the room
asks for ten-second batches. Add `spread` to try a separate time slot for
each group of machines. The final tick flushes pending work in both cases. The run
checks two times against one minute. `catchupMs` starts when the last client
sends its final batch, including time waiting for that answer. `drainMs`
starts at the scheduled end, so a generator falling behind cannot mask
a backlog. Both end after all machines reach the final counter. The
comparison and history audit run afterwards. A null percentile means too
few peers saw individual writes before subsequent edits replaced them in a
page. Only the normal run has a latency target.

### Local sample on 29 December 2026

The populated fixture occupied 51.2 bytes per ordinary receipt. Two runs
measured 35.6–49.7 ms to open, 11.0–12.2 ms to save, 3.7–22.1 ms to retry,
2.9–4.0 ms to retry a 29-day-old save, 9.9–12.8 ms to clean one page and
7.6–8.3 ms to trim one page. Each save or retry read five SQL rows.
Neither retry wrote a row. The two maintenance calls read 164 and 240 rows.

| Five minutes, 64 machines | Normal | Rush, aligned | Rush, staggered |
| --- | ---: | ---: | ---: |
| Saves audited once | 5,000 | 50,000 | 50,000 |
| Checked reads | 250 | 2,500 | 2,500 |
| Seconds past scheduled end | 0.27 | 10.02 | 39.47 |
| workerd CPU seconds | 17.48 | 169.47 | 183.78 |
| Four clients, total CPU seconds | 30.03 | 135.60 | 164.94 |
| Controller CPU seconds | 2.04 | 0.99 | 1.19 |
| Longest room probe in seconds | 0.15 | 5.03 | 7.65 |
| Peak workerd RSS in MiB | 358 | 409 | 406 |

All folders matched. At normal speed p95 was 1.226 s and p99 was 1.271 s.
The runtime replacement and reconnect took 0.81 s. A second normal run
measured 1.250 s at p95, 1.310 s at p99, a 1.41 s reconnect and 285,052
inbound messages per hour. The rush had no restart.
The aligned rush saw up to 95 ms of client event loop delay while a save
answer took up to 4.52 s. Room delivery merits further profiling. Staggering
raised acknowledgement traffic from 19,136 to 26,816 messages and did not
improve the measured drain time. These runs shared a Linux VM with other
work, so the difference cannot be attributed to scheduling alone.

At normal speed the clients sent 4,235 save packages, 19,200 acknowledgements
and 250 reads in five minutes. With 64 initial hellos and no restart, this
projects to 284,284 inbound messages per hour. The timed run wrote 20,000
rows and read 89,649 rows, equivalent to 240,000 writes and about 1.08
million reads per hour at the same rate of restarts. The separate initial
upload took 40,343 writes and 50,784 reads. Budget for that upload once,
plus retention, reconnects and any full comparisons. These are counts from
local execution and estimates for longer runs. No hosted service was used.


A separate 100-second CPU profile of 16,666 aligned rush saves sampled
SQLite execution in 56% of active stacks. Receipt page lookup accounted
for 28%, receipt flush for 22%, and delivery for 15%, including 10% in
page construction. These overlap. Reusing each receipt page within the
transaction cut one read per save but changed total workerd CPU only
from 45.82 to 45.38 seconds. Neither this extra buffer nor a second file
cache was retained. The longer run includes more time under the brake
and a longer shared log, so these proportions are approximate.

## One active Drive with storage accounting

Run `pnpm exec tsx apps/drive-rooms/load/parallel.ts 60 1 --sizes` locally.
Two aligned one-minute runs used 50 machines, 1,000 agents and a 10 GB
limit. Each started with one million versions and two million receipts,
restarted workerd halfway through, and delivered all 1,000 saves to the
other 49 machines. No save was lost or counted twice.

| Per active Drive in one minute | Run 1 | Run 2 |
| --- | ---: | ---: |
| Incoming WebSocket messages, including 100 hellos | 4,150 | 4,050 |
| Calls to the organization for reservations and returns | 19 | 22 |
| Drive SQL rows read / written | 45,904 / 4,000 | 45,922 / 4,000 |
| Drive key reads / writes | 1,059 / 22 | 1,062 / 22 |
| Organization SQL rows and keys read / written | 166 / 55 | 190 / 61 |
| Total reads / writes | 47,129 / 4,077 | 47,174 / 4,083 |
| Delivery p95 / p99 in milliseconds | 1,248 / 1,393 | 1,965 / 4,074 |
| Restart in milliseconds | 891 | 3,609 |

The measurements include the restart and recount. For longer projections,
count that cost per restart. The initial upload, final audit, alarm operations
and test probes are outside the row counts. The harness issued 50 local
tickets once and reused them on restart. No five-minute report came due.
Budget one server request and one statement per changed organization per
five minutes plus the daily refresh, which uses the same reporting window.
