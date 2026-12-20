# Design performance measurements — 2026-10-27

Status: implementation and regression protection are reviewed locally; full
numerical performance acceptance is **not established**. The owner requested
ending native performance iteration and delivering the reviewed PR with the
remaining budgets recorded. Do not describe this as an overall 100× speedup,
zero-latency rendering, or a current-build acceptance pass.

Mode: single session, GPT-6; no delegated agents. Design remains available for
Personal Local and organization-owned Local workspaces. Cloud Design remains
unavailable; compatibility fixtures grant no owner authorization.

## Reference machine and method

Apple M4, 16 GiB RAM, macOS Darwin 25.3.0, Electron 43.8.3,
Chromium 150.0.7871.250; 60.0024 Hz display, 1440 × 1000 viewport, DPR 2.
Qualification uses optimized production assets and a compiled engine in an
unpackaged isolated Dev profile, without HMR, mock Keychain or disabled
background scheduling. It does not qualify release packaging.

Memory is sampled physical footprint for the app, GPU, renderers, engine and
observed descendants, tracked by process start identity through retirement.
It is not RSS, JS heap or encoded-cache size. Input latency and frame intervals
use Chromium presentation records, not rAF counts or optical latency.
Opening readiness includes driver observation; it is not first-pixel latency.

## Last complete 100-cycle workload

The v136 run finished on 2026-10-26 at 21:56:24 UTC with source digest
`9136ce3ab5037ecca3df8df520f5d72d598134315e7ebcffb94ce01d3fc0c597`.
It covered 100 Personal/organization Local round trips, Design suspend/return,
ten source-change/restore cases, cache pressure and native hide/show. All three
paired visible/hidden idle observations exceeded 60 seconds.

| Measurement | Recorded result | Target | Result for this build |
| --- | --- | --- | --- |
| App + engine sampled peak | 2.200435 GiB | ≤2.5 GiB | Met |
| GPU sampled peak | 638.220169 MiB | ≤768 MiB | Met |
| Fixed warm median | 1.234216 GiB | ≤2 GiB | Met |
| Largest settled block median | 1.237848 GiB | ≤2 GiB | Met |
| Maximum retained growth | 0.294250% | ≤5% | Met |
| Worst incremental visible Design CPU | 0.133664 percentage points | <1 percentage point of one core | Met |
| Hidden optional jobs | 0 in every paired observation | 0 | Met |

Visible/hidden CPU pairs were 2.101147/2.630816%, 1.946677/1.813013%, and
2.125330/2.572340%. Deltas were −0.529670, +0.133664 and −0.447010 percentage
points. Negative samples are observation variation, not proof of CPU savings.

| Gesture / repetition | Input-to-present p95 (ms) | Frame p95 / p99 (ms) | Partial / dropped frames |
| --- | --- | --- | --- |
| Pan 1 | 35.079 | 16.667 / 16.667 | 0 / 0 |
| Pan 2 | 37.619 | 16.667 / 16.667 | 0 / 0 |
| Pan 3 | 41.877 | 16.667 / 16.669 | 0 / 4 |
| Zoom 1 | 53.458 | 16.667 / 16.677 | 89 / 4 |
| Zoom 2 | 51.769 | 16.667 / 16.669 | 89 / 3 |
| Zoom 3 | 39.306 | 16.667 / 33.333 | 0 / 5 |

This run failed zoom latency, partial-frame and frame-time acceptance. Keep the
targets unchanged: input p95 <50 ms, frame p95 ≤16.7 ms, frame p99 ≤33.3 ms,
and no partial frames. 33.333 ms does not pass by rounding. Later camera
changes have not repeated this full soak.

## Later production diagnostics

The v159 diagnostic used source digest
`20d348a131c1b8369e02fd27250f11c0b6b63e9158410624209c8e62b49961e5`
and finished on 2026-10-27 at 02:00:47 UTC. All three gesture pairs completed
with zero partial frames, but timing still failed:

| Gesture / repetition | Input-to-present p95 (ms) | Frame p95 / p99 (ms) | Dropped frames |
| --- | --- | --- | --- |
| Pan 1 | 52.578 | 33.332 / 33.333 | 3 |
| Pan 2 | 51.169 | 33.332 / 33.333 | 0 |
| Pan 3 | 42.710 | 16.667 / 16.667 | 0 |
| Zoom 1 | 52.460 | 33.332 / 33.333 | 4 |
| Zoom 2 | 58.213 | 16.667 / 16.668 | 0 |
| Zoom 3 | 56.031 | 33.332 / 33.333 | 0 |

Sampled app/GPU peaks were 2.041635 GiB / 733.657692 MiB. This diagnostic
omitted the soak and idle phases; its peaks cannot replace the full workload.
The 256-frame readiness observations were about 4.32 s cold and 315 ms warm;
Personal/organization Local warm observations were 178/172 ms. These are driver
readiness observations, not input latency.

The latest candidate coalesces continued native zoom paints while preserving
the immediate first response, ordered deltas and cursor anchors. Its native
source digest was
`6ffdd9e611327267880edd5abace6e49fc997fa4207c92b49fee2a38fc13639c`.
The v164 diagnostic lost foreground ownership after two gesture pairs; zoom
p95 was 57.070 and 64.208 ms, and one pan had insufficient camera samples.
Later foreground diagnostics produced no complete gesture set. They do not
establish a latency improvement for this candidate. The final diagnostic
stopped during setup. All observed native processes were verified retired and
the external overlay's prior visibility was confirmed.

A Linux Chromium regression reduced compositor backing from 134,156,360 to
3,194,296 pixels at the tested overview scale (about 42×). This is a backing
pixel result, not a native RAM or overall performance ratio.

## Reproduction, diagnostics and future work

`pnpm electron:local` starts the checkout's isolated Local development app.
Generate disposable source with
`bun scripts/design-performance-fixture.ts --frames 256 --layout grid --output <new-directory>`.
The owner fixture and production workload are documented in the
[performance playbook](../playbooks/performance.md). Account-free Local mode
pins Personal and cannot qualify organization switching. Never seed, replace
or delete a normal user profile to prepare a benchmark.

Recover `pnpm design:performance:native --status` before another launch. Use
`pnpm design:performance:native --source-digest <verified-sha256>` for the full
workload. A lost result leaves execution unknown. Foreground loss invalidates
gesture coverage; never ignore an unrelated overlay while sending input.
Preserve failed runs and verify every observed process has retired. Native
failure reports now retain a bounded helper reason instead of the entire
serialized input sequence, so command readback remains recoverable.

Resources and Copy diagnostics include app, renderer, GPU, engine, provider
and PTY descendants; per-process CPU/memory and sampling provenance; system
pressure/swap/thermal context; and scrubbed recent logs. Bounded
`[Zeros resources]` history samples the full owned tree every ten minutes and
on Copy, even with the popover closed. Independent cumulative CPU windows do
not borrow an inspector poll's baseline. Missing readings remain unknown;
the cheap Electron-only summary is not full-tree evidence. History contains
no argv, environment values, page titles or workspace names. Other Zeros
instances are reported separately, not charged to this app.

Regression evidence: 1,035 Design tests / 79 suites; 16 camera browser checks;
20 source/vector browser checks covering warm reuse, fidelity and allocation;
64 resource/Copy checks / seven suites; and 197 fast performance checks with
one platform skip. The earlier root run passed 20,977 tests with 22 skipped;
it predates the final small camera/driver edits. The macOS engine smoke passed
with the engine unchanged afterward. Final PR checks and review outcomes
belong in the delivery receipt, not the native measurement claims above.

Remaining work is consistent production pan/zoom presentation and a full soak
on the final interaction implementation. Future modules must retain exact
owner/source keys, bounded caches/queues/processes, cancellation tied to
retirement, and inert hidden surfaces. Extend the workload when adding
rendering, media, fonts, assets or background work. Larger-than-256 documents,
Cloud Design and another rendering backend need separate qualification.
Never inherit a passing CPU/memory claim from an older source digest.

Private evidence remains under `.context/design-performance-targets-2026-10-26/`:
the v136 full report, v159 readback/traces, v164–v168 diagnostic receipts and
regression logs. Raw profiles, paths, identities and traces are not committed
to the public pack.

## Delivery verification — 2026-10-27 03:13 UTC

zstack version: 0.1.7. Mode: single session, GPT-6, following the owner's
instruction to finish review and delivery without further native benchmarking.
Reviewed integration base: `2bf2977b208e6d1be3c75e90bbc6b12d37bbd944`.
Final reviewed source manifest:
`e0a18f39825f8e98eeaaf1e6d21539eabc54e1984a09d082eb825f889d85f8db`.
This identifies the local verification below, not a new native measurement.

The complete Review Agent / zstack-review pass found two P2 issues in older
qualification drivers: hidden cleanup rejected intentional warm caches, and
passive owner visits / baseline sampling required an editor iframe. Both were
fixed. Read-only source provenance now checks the current native authority and
generation; hidden cleanup rejects active work while bounding completed caches.
Authored owner markers remain checked during explicit capture. The follow-up
review found no remaining actionable defect. Native latency acceptance remains
open as recorded above.

- Focused review regressions: 79 passed in five suites. An initial follow-up
  caught the new diagnostic import missing from the optimized qualification
  probe; its export map was corrected before the passing run.
- `pnpm test:git` across the adjacent Design renderer, engine, protocol,
  design-web, native-driver and Electron directories: 3,987 passed, 18 skipped;
  357 suites passed, two skipped. Run with CI's `umask 022`.
- `pnpm check:design-performance`: 202 passed, one platform skip, 16 suites.
- `pnpm typecheck`, `pnpm lint`, `pnpm check:ui`, `pnpm build:ui`,
  `pnpm design:docs`, preload, Electron hardening, packaging paths, deep-link
  schemes, runtime pins, Vite environment, Cursor ASAR and license checks passed.
- `pnpm check:secrets`: 7,449 tracked files passed. CI selection includes the
  full path-selected lanes and all browser shards through `ci:ui-smoke`.
- Strict zstack eval validation: 302 valid cases. Historical replay is not
  claimed for this unmerged change.
- `pnpm check:protocol` returned its advisory exit 1 for the compatible optional
  `apiKeySource` field. CI explicitly marks this heuristic advisory; no required
  wire field changed and the protocol version was not raised to silence it.

Local delivery logs are in `.context/design-delivery-2026-10-27/` in the
integration checkout. Earlier full-root, browser-shard and macOS-engine evidence
is recorded above with its limits. Final CI and merge state belong to the
latest head of [PR #695](https://github.com/Withso/zeros/pull/695); this receipt
records local verification before that delivery commit.

### CI fidelity-test follow-up

The first delivery head, `2449e55d25fa445b93d0f8e0d09b60cee9f662ac`,
passed the browser, macOS and security checks. Both attempts of
[CI run 40443340421](https://github.com/Withso/zeros/actions/runs/40443340421)
failed the same HTML/SVG pixel case with 285 different pixels. The retry did
not resolve that failure.

An isolated fontconfig setting reproduced the exact 285 pixels locally:
slight hinting with RGB subpixel rendering enabled. The HTML reference used
LCD text antialiasing while the SVG image used grayscale. Disabling LCD text
in the comparison browser produced zero differences in all six repetitions;
re-enabling it restored all 285 differences. The whole surface suite then
passed 43 tests with the previously failing fontconfig setting and its
original pixel threshold unchanged. This test-only change does not alter
application rendering or establish another native performance result. The
CI playbook now records this environment distinction.

## Canvas performance pass — 2026-11-07

Mode: co-masters (Claude Opus 5.5 renderer + measurement; Claude Opus 5.5 max
limits + engine scale), no subagents. Reference machine as above (MacBook Air
M4, 16 GiB, macOS 26.3.1, Electron 43.8.3, Chromium 150), but measured while
the owner kept working: built-in 60 Hz display, DPR 2, 1440 × 900 window,
memory pressure with 9.7–9.9 GiB of swap in use, `BTLEServer` near one core.
Treat absolute numbers as this machine's working state, not a quiet lab.

Harness: a local CDP driver (not committed; evidence under `.context/bench/`)
builds the optimized renderer and compiled engine with the native workload's
helpers, launches an account-free Local profile in a floating window visible
on all Spaces, and records per-process CPU/physical footprint, Chromium
presentation traces and memory-infra dumps. Fixtures: the repository's own
`Zeros - Design` page (37 frames), the 256-frame grid, and a 26-page × 1,000
replica of the real frames from #885's fixture generator.

Lessons that changed the method:
- 120 Hz `Input.dispatchMouseEvent` wheel injection queues behind DevTools
  acknowledgements. A trivial page also capped near 35 fps with ~85 ms
  input→present, so early "30 fps" results were partly the harness. Chromium's
  `Input.synthesizeScrollGesture`/`synthesizePinchGesture` (vsync-aligned,
  Telemetry's smoothness input) gives a trivial page 60 fps, 0 dropped and
  ~33 ms input→present. This Mac's swap→presentation floor is 21–23 ms.
  Native CGEvent gestures need foreground ownership, which macOS refuses while
  the owner works.
- An occluded or other-Space window produces no frames; synthetic gestures
  then wait forever. Keep the bench window on all Spaces, check visibility
  before every phase, and treat hidden time as a paused measurement.
- The bench engine lacked the native watch host, so idle engine CPU measured
  the stat-polling fallback (production macOS uses FSEvents through it).
- A peer agent's Conductor message into the measuring chat unbinds the
  owner's Mac from that chat; co-masters coordinate through shared files.

Root causes found and fixed (renderer, PR on branch
`iamarunrk/canvas-performance-optimization-v3`):
- Warm reopen of 256 frames spent 2.82 s of 3.11 s in `getPropertyValue`:
  each source admission read computed style inside a React layout effect.
  Colors now resolve in one batch before composition. Warm reopen
  3,008 → 254 ms; real page 170 → 82 ms.
- Camera paints did O(page) DOM work per frame. With chrome-write skipping,
  tracked hover/focus, bounds-first hit testing and pan-only prefetch
  throttling, the 256-frame pan improved (3 reps): p99 frame 66.7 → 33.3 ms,
  partial frames 38 → 0, dropped 2 → 1, renderer CPU 35 → 22%, total
  CPU 47 → 35%.
- Input-driven main frames started mid-interval; a gesture frame clock keeps
  them on the display cadence while a gesture is live.
- On large pages the preparation lane prepared every mounted frame and
  re-rendered the page mid-gesture. It now yields to live gestures and
  prepares the frames nearest the camera center first. (An interim cap at the
  source-surface admission limit was removed again by the overview below,
  which shows every prepared frame as a picture.)

### 1,000-frame overview (26 pages × 1,000 replica, first page) — 2026-11-07

Builds: #886 (engine, through 627da1bc/cdda02fc) plus this renderer. Each row
is one cold profile (pictures cache empty) on the same Mac; the window was
hidden for 48 s of lod5's open (production pauses while hidden).

| Run | Change | Frames showing content | Warm reopen | Pan p50 / dropped | Renderer RSS |
|---|---|---|---|---|---|
| lod5 | vector pictures, placeholders | 678 / 1,000 (display budget full) | never complete (31 s settle) | 116.7 ms / 158 | 2.1–2.6 GB |
| lod6 | + 64 px mini level, SVG images released, raster after gestures | 1,000 at 189 s | 1.05 s | 50 ms / 117 | 2.1 / 1.8 GB |
| lod7 | + overview neighbourhood mounted, mini covers off-screen | 1,000 at 163 s | — | 16.7 ms / 6 | 2.2 GB |
| lod8 | + GPU tile context warmed at idle | 1,000 at 147 s (100 at 9 s, 500 at 55 s) | 1.03 s | 16.7 ms / 24–31 | 2.0–2.2 GB |
| lod9 | #886 at 8e4ce9fa (catalog reads 1,224 → 204 per open) | 1,000 at 198 s (window hidden briefly) | 0.85 s | 16.7 ms / 2–3 | 1.9–2.3 GB |
| lod10 | + residency changes held until a gesture rests | 1,000 at 138 s (100 at 8 s, 500 at 56 s) | 0.95 s | 16.7 ms / 2–3 | 2.1 GB |

lod10 also measured: idle CPU 11.9% visible / 3.5% hidden (lod9: 127% /
2.9% — its idle phase began while pictures were still being produced);
inspect select→editor ready p50 542 ms, max 594 ms (lod8 max 8.3 s); zoom
presented 171–175 of ~420 display frames (lod9 146–186), p95 183 ms.

What each fix found:
- Frames had no visible extent until content arrived; cold frames now paint
  their surface fill, so all 1,000 positions show in the first frame.
- Every real frame had `surfaceCost: null` (imported style sources), so all
  pictures queued on the serial native capture host (~0.37 s each). #886 now
  costs them; the renderer pictures Local frames from their source vector,
  four at a time.
- At the fit zoom a frame paints 22–51 device px, but the smallest level was
  128 px at 8 bytes/pixel: 1,000 pictures needed ~98 MB of the 64 MiB display
  budget and coverage stopped at 678. The 64 px mini level needs ~25 MB.
- `rasterizeDesignVector` kept each decoded SVG image (a whole laid-out
  document) until GC: 263 documents with 4 iframes. Its source is now removed
  after drawing, as the vector cache already did.
- Only the visible frames and 12 neighbours stayed mounted, so every pan step
  remounted frames at the screen edge: one synchronous React render of the
  page per camera change (pan main thread 3.8 s busy of 3.9 s, ~66 ms script
  per step). An overview keeps the neighbourhood mounted; pan 8.6 → 60 fps.
- The first zoom-in created the WebGL tile context inside a frame (538 ms
  waiting on a busy GPU process). It is created at idle after opening.

Still open (2026-11-07): zoom from the fit view into frames drops ~230–270 of
~420 frames (p95 183 ms). The cost lands at each rest between pinch steps:
page-wide mount/unmount and source admission, ~1.7 s of style recalculation
from per-frame chrome scale writes (pictured overview frames are not GPU-tiled,
so each keeps a CSS stroke), and tile materialization. Drawing overview
pictures and outlines in the GPU plane would remove the per-frame DOM work. Renderer RSS stays near
2 GB on this fixture (memory-infra: PartitionAlloc objects 499 MB, Oilpan
263 MB, malloc 227 MB, V8 116 MB, cc tiles 87 MB) and needs a heap-level
breakdown. A first open still costs ~0.4 s of mostly renderer-main-thread work
per frame (surface document plus SVG raster), so 1,000 frames take ~2.5 min;
moving frame documents out of the canvas process is the structural fix.
#886 has the re-preparation fix for style-build status events pending.

Caveats and open items (2026-11-07):
- Every completed A/B set ran while a temporary instrumentation edit had
  disabled the density-change replan for live gestures. Their zoom rows
  showed dropped frames rising from 2 to 4–6 of ~365. The branch restores
  zoom planning on every paint, as on origin/main. A clean zoom re-measure
  is pending: after the owner's external display disconnected, macOS stopped
  rendering the floating bench window during the owner's session.
- Unchanged within noise: real-page pan/zoom (already 16.7 ms p50/p95),
  inspect select→editor ready (real 128 → 123 ms, 256-frame 184 → 185 ms),
  idle CPU, cold open (6.4 → 6.1 s for 256 frames; engine/vector bound) and
  memory (256 frames ≈ 1.0–1.3 GB total).
- 26 pages × 1,000 heavy frames: origin/main refuses the directory (fails
  closed at the old 256-frame cap). With #885/#886 at 1d36f7b9 plus the
  first renderer commits, cold open took 148–183 s, covered only 197–278 of
  1,000 frames and was engine-bound (47–110% CPU, up to 1.3 GB RSS); pan ran
  at 10–15 fps while preparation continued; total memory peaked at
  2.2–3.4 GiB. The owner chose pictures for zoomed-out pages (sharp, never
  enlarged, full quality once zoomed in); see the overview section above.

## Cloud preview and Local preparation comparison

To isolate a frame picker's cost, alternate the same two frames in small and
1,000-entry catalogs. Separate opening the menu, selecting to decoded pixels,
and the worker response. Verify the target title and image each time. In a
Linux optimized viewer with a loopback worker, the large menu previously
mounted all 1,000 rows. A windowed picker mounted 13–16. Verify A → B → A
against a changed dependency and a missing file as well as the warm path.
Count returned images separately from revision-only replies. A quiet image
observer cannot prove that no requests occurred.

For Local, compare identical generated source on the original and extracted
preparers. A pass over 1,000 frames with one shared stylesheet gave identical
sanitized HTML and 999 stylesheet cache hits on both. Keep aggregate process
RSS, renderer working set and macOS footprint separate. Record the actual
active tab with the time series before attributing background CPU to a hidden
canvas.

## Cloud canvas verification, December 2026

Count catalog requests, picture requests, revision-only replies and Chromium
captures separately. On a 1,000-frame page, verify that fit-all asks for at
most 16 pictures and that hover and drag add no requests during movement.
A Linux loopback run of the read-only canvas opened with six visible frames.
Refresh returned six revision-only replies without recapturing. A request
count alone would have missed that saving. Check tab reactivation with a
freshly allocated but equivalent catalog, as object identity alone can
restart the first capture. Measure the Mac and Boat separately before making
any end-to-end latency or CPU claim.

For dense pan, start with every frame, border and label inside the viewport.
Use a 1,050 × 800 browser window at 1× density. Send one wheel delta per
animation frame for 60 steps, then reverse for 60. Measure animation frame
intervals separately from time inside the paint callback. In a Linux Chromium
loopback run with other tests running, the 95th percentile interval was
33.4 ms with a redraw on each step and 16.7 ms when moving the painted
overview. Both runs made zero picture requests during movement. Fit-all
includes outlines for uncaptured frames. Repeat with a clipped edge and
check newly exposed content, where the canvas must redraw. This is a
single comparison under load, not a native performance threshold.

## Cloud thumbnail sheets

For a sheet-capable worker, count distinct frame positions drawn after
Fit All, including the last selected frame. The 16-frame cap above still
applies to older workers. A sweep can return every requested picture and
still leave gaps if retained detail pictures displace visible thumbnails.
Visit distant frames at high zoom before fitting the page to exercise
this case. Keep the 48 MiB decoded budget and check that a second visit
can reuse verified sheets after selection changes their request order.
The scene picture and worker preview tests cover these cases.

## Reopening a dense page

Open the first six frames, jump to frame 1,000, then Fit All. Compare the
frame IDs in each sheet before and after hiding the tab. Filtering out the
eight warm frames before grouping changed all 42 groups on the original
772 × 874 canvas. Test both first and second reopens and count visible
positions independently of request completion. A fast second reopen alone
can miss the expensive first one. Verify an edited frame survives another
hide and reopen without restoring obsolete pixels.

## Dense overview verification

Repeat the 1,000-frame Local workload in reverse build order. Count positions
every two seconds through the last increase and record missing frame IDs,
their actual demand ranks, capture results and decode leases. A completed
60-second sample in one trial can miss persistent gaps in the next.

For Cloud, separate time to first cached pixel, all visible positions and
completion of source verification. Reload the renderer as well as hiding it.
Change one source, recheck the whole page and reload again. Count frames
prepared and captured separately. Measure worker RSS in a dedicated process
because a bundled test server can trigger the worker's memory guard on its own.

If all requested leases are decoded but positions stay dark, sample the
encoded images alongside the displayed cells. A whole-sheet uniformity
test missed a contiguous run of blank crops mixed with valid neighbours.
For a retry, measure both the number of sheet reads and how many individual
cells changed, and verify that valid neighbours and intentional transparency
survive. Test reduced-memory scheduling separately from ordinary cold speed.

For one through nine visible frames, measure first preview, all visible
previews, and final sharpness separately. Count time from the tab click,
including catalog lookup. Test a stalled catalog followed by a stalled image
against one shared placeholder deadline. After a distant detail jump and
Fit All, revalidate the unchanged overview after browser retirement and
check whether every requested miniature carried its revision.

## Cloud canvas and checkout changes

Use the real workspace refresh bus for agent-turn tests. Simulate several
checkout notifications during a slow catalog read, then change placement,
remove a selected frame and switch owners. Check request counts alongside
what stays visible. A catalog revision identifies geometry, while a source or
dependency edit can change the picture without changing that revision.

Measure panel open and resize separately from an explicit Fit or Reveal.
Opening the floating inspector should preserve the canvas backing size
and issue no preview reads. Fit and Reveal account for the visible panel.

## Shared canvas input and placement changes

Drive both editor and preview through the workbench boundary. Replace a
workspace object without changing its semantic key during a slow catalog
read, then revoke the preview key. Expect one request followed by a cancel.
Test native passive wheel ownership separately from cancelable browser
wheels. Count viewport bounds reads during a full pan and each pinch burst.
Measure camera math separately from paints and host work. A short CPU
sample of a worker excludes time spent rendering in child processes.

## Active layer editing

Keep HTML and CSS mutation imports on the worker side of the Design socket.
The control-plane scope test follows imports through the inbound transport,
so the common source store must stay independent of the editing adapter.
Check both new and old socket capabilities. In a large page replay count
layer reads during viewing, apply operations during typing and after save,
and individual recaptures. Race the save against a second writer and a lost
reply, then verify the file on disk and what the inspector retains.

Measure native Local and hosted Dev separately. For a measured Cloud frame,
check the layer offset at a fractional camera scale and count writes over
the whole drag. Wait for an enabled redo control after undo, then compare
the source byte for byte. Both history buttons may already be mounted.

## Shared canvas editing checks

Compare both native paths using the same authored nested frame. Keep
selection, spacing, clipboard and layout semantics in the current canvas
helpers. Test an Option drag and inspect both saved sides. Check the actual
subtree and stable IDs after copy, nest, undo and redo. A correct screenshot
alone cannot establish any of those results. Include an unmerged index entry
even when the working file has valid HTML, then resolve it and verify the
draft is still attached to its original frame.

For dense charts, vary each bar's height. Count boxes with full inspector
coverage as well as response bytes. Identical markup can have distinct used
sizes. Include the last item in the assertion, keep the table budget fixed
and verify that changing one selected layer cannot mutate a shared record.

## Multi-layer editing and frame changes

Test a copy between registered frames that have overlapping layer IDs.
Select two siblings and check that moving both preserves their different
initial offsets, mixed fields stay mixed until edited, and one save updates
both. After a paste, switch away and back before undo. Compare both HTML
files byte for byte and retry after an independent change to each. Include a
relative image, a local stylesheet and a component tied to the source frame.
Count calls at the direct bridge. A pointer sample or text keystroke should
never send a write.

## Page tools on a remote renderer

Start with the inspector open and the page zoomed in. After saving a note,
wait for its text on the canvas as well as the change on disk. Create a Live
Page larger than the viewport and click its preview control without scrolling
the window. Verify that opening and panning issue no Live Page reads, loading
a second card releases the first picture, and hiding the tab cancels work.
After undoing a preset, check the frame picker and the camera. Also simulate
an external revert before the post-save read. The original hash can be a
fresh answer and should release the toolbar without reviving stale history.

## Live interaction and capture

Use a loopback test app with a button that changes a heading and body
padding larger than the heading. Click, type and erase in a field, then
pick the heading. Verify the VM kept the changed text, the picked element
did not receive a click, and the resulting frame actually paints text.
Saved markup alone cannot reveal a crop displaced by the app's body styles.
Check a retired input ticket and verify that a writable chat on another
workspace cannot receive a pick. Exercise a complete undo and redo cycle
at the entry limit with small edits before testing byte eviction.

## Distinguish an active app from an idle canvas

For VM playback, verify both changing pixels and the end of delivery.
Use a loopback fixture that sets an HttpOnly cookie, requires it on a
mutation and a socket handshake, then changes visible text through the
socket. Count requests at a second origin. Try the old input ticket after
the next command and close with an image still pending. Repeat with a CSS
frame containing a script sentinel to prove the two execution modes stay
separate. Measure quiet time after the active window and record desktop
and VM observations separately. A quiet bridge alone says nothing about
a timer inside an app or the worker's resident memory.

For an unchanged-frame render count, wait for the fixture's initial
pictures, the batched change notification and the unselected document's
retirement before resetting counters. A visible image can precede that
notification. Counting the initial handoff as a refresh can add a canvas
render even on the original Local renderer. Keep the refresh assertion
unchanged and check selection and inspector stability separately.

## Rehearse the production socket

Exercise a new operation through both the desktop capability handshake and
the worker dispatcher. Include an older peer in the tests. When evaluating
a helper in a browser context, verify that the built function is
self-contained. A transpiler's injected naming helper can be available
in the worker and absent in the page. Inspect the actual CSS rule list
to ensure preview-only animation resets are excluded from authored styles.
