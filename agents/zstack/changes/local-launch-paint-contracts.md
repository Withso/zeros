# Local launch paint: provisional slots, launch caches and boot milestones

Target: `playbooks/performance.md` (launch and restore).

- **A message patch made a provisional slot resident.** Symptom: a send typed
  over the cached Local paint left the cached rows standing in for history.
  Cause: `patchSession({ messages })` defaulted `transcriptState` to
  `resident`, so the engine window's publish saw a resident slot and returned
  early. Rule: only a patch that names `transcriptState` may promote a
  `loading` slot that carries a `transcriptPresentation`; the hydrate publish
  keeps Local queued rows the send queue still owns. Encoded in
  `sessions-store-provisional-patch.test.ts` and `local-transcript-hydrate.test.ts`.
- **A memory-only list blanked a launch surface.** Symptom: archived and Local
  main-checkout folders showed an empty workspace area until the engine
  answered. Cause: `useActiveWorkspace` waits for the archive rows, which were
  never persisted. Rule: any list a launch surface waits on gets a validated,
  complete-or-nothing launch copy seeded as provisional (incomplete) data.
  Encoded in `archived-workspace-launch.test.ts`.
- **Measure painted milestones after presentation.** One frame callback runs
  before its frame paints; use two (`boot-timeline.ts`). Renderer
  `console`/`logEvent` lines reach `app.jsonl` through `log_submit`, so a
  renderer launch line needs no new IPC.
- **Measure before moving SQLite work.** Coalesced streaming flushes cost
  p95 6.6 ms with four chats streaming on an M-series Mac (2.4% of engine
  time); that does not justify a worker.
