# Pass 2 orchestrator audit (code-level, read-only)

Traced in source at origin/main 6b56032; **not yet reproduced in the app**. Victor: reproduce each on the Mac
before fixing, and drop anything that doesn't reproduce. Paths are under `apps/desktop/src/` unless noted.
IDs (S/P/M/L/I/C) are referenced in PR titles and the backlog.

## S — Send and composer feedback (highest felt impact)
- **S1** `renderer/features/agent/agent-chat.tsx:5193-5196,5325-5327`
  - Problem: while a turn runs, the composer's only button is Stop. Clicking it with a draft cancels the turn. Enter queues (`submitRef` :4435), but a pointer user can't queue.
  - Fix: with a draft present, the button queues the message; Stop moves to its own control. (Needs You.)
- **S2** `agent-chat.tsx:4015`
  - Problem: `await sideChatHandoffFor()` runs before `runSend` with no `setSendPreparing`, so Enter looks dead on a cold cache.
- **S3** `agent-chat.tsx:3907-3922,3963-3967`
  - Problem: attachment encode and design-frame prep are awaited before the composer clears and the bubble appears.
  - Fix: optimistic pending bubble plus composer clear in the same frame; attach the encoded blocks when ready.
- **S4** `agent-chat.tsx:3649-3664,3873-3889`
  - Problem: the hydrate, transcript-attach, video-frame and recovery awaits hold the text in the composer. Same fix as S3.
- **S5** `renderer/shared/ui/primitives/elements/prompt-input.tsx:118-140`
  - Problem: Send/Stop have no press state. There is no `:active` state anywhere in the primitives.
  - Fix: add `active:scale-[0.97] transition-transform duration-fast motion-reduce:transform-none` to Button/IconButton (`shared/ui/primitives/button.tsx:22`, `icon-button.tsx`).
- **S6** `turn-container.tsx` / `transcript-turn.tsx`
  - Problem: your own new prompt pops in.
  - Fix: a ≤120 ms opacity-only `softEnter(...,{travel:0,blur:false})` for your own send only. Never on history load.
- **S7** `renderer/.../use-sticky-bottom.ts:320-336` (called from `agent-chat.tsx:2985`)
  - Problem: native smooth scroll on send has no duration bound.
  - Fix: jump instantly, or cap at ~200 ms.
- **S8** `agent-chat.tsx:712-733`
  - Problem: edit-and-resubmit awaits cancel/encode before the transcript changes.
  - Fix: show the edit optimistically for Local.

## P — Cold restart → first transcript paint
- **P1 HIGH** `engine/zeros-engine.ts:2687-2707`, `engine/git/turn-recovery.ts:86-130,142`
  - Problem: `settleOrphanRunningTurns` (~4 s on a big repo) and `repairUnattributedFinishedTurns` (≤1 s) block transport start after a quit or crash mid-turn.
  - Fix: mark orphaned turns failed synchronously; move attribution and repair into `startStartupMaintenance`.
- **P2 MED** `zeros-engine.ts:2489-2797`
  - Problem: about 15 serial boot phases run before `this.local.start()`.
  - Fix: start the transport early with a read-only allowlist (`chats.snapshot`, `messages.window`, `messages.windowOlder`, `turns.get`); gate mutations on recovery being done.
- **P3 MED** `electron/main.ts:1789-1805`, `electron/sidecar.ts:954`
  - Problem: the engine spawn waits for keychain, GitHub store, browser service, design capture and agent control.
  - Fix: spawn once PATH is ready; push the endpoints later.
- **P4 HIGH** `engine/db/messages.ts:329-354,238` (`snapToTurnStart`)
  - Problem: a 200-row request can return up to 1000 rows, with no byte budget.
  - Fix: a ~2–4 MB payload budget; when exceeded, fall back to `turnOpeningRow` (:378).
- **P5 HIGH** `renderer/platform/bridge/runtime-client.ts:40-48`, `packages/protocol/src/schemas.ts:141`, `engine/transport/local.ts:168-193`
  - Problem: frames over 16 MB are silently dropped, so `messages.window` hangs for 60 s and shows "Chat history isn't available yet". `TextEncoder().encode` also copies every frame.
  - Fix: the engine rejects over-cap responses explicitly; the renderer skips the encode when `raw.length*3 <= cap`.
- **P6 HIGH** `renderer/features/agent/message-persistence-tracker.ts:15-49`
  - Problem: `messageSnapshotsEqual` stringifies every row with no identity check, and also does a key-sorted fallback. It runs in `retainMessageReferences`, in `reconcileChatMessages` (`sessions-provider.tsx:5654-5665`) and in hydrate (:5852-5854).
  - Fix: `if (a===b) continue`, then compare a per-row `rev` (the DB column exists; return it on the wire).
- **P7 MED-HIGH** `sessions-provider.tsx:5745-5749` (callers `app-sidebar.tsx:862`, `sidebar-workspace-hover-card.tsx:61`, `use-warm-workspace-history.ts:24`, `chat-view.tsx:468`)
  - Problem: hydrating a resident chat refetches the full window on every hover and every switch back.
  - Fix: send a not-modified marker (max `rev`/`dbHead`).
- **P8 MED** `agent-chat.tsx:2706-2767`
  - Problem: the hasOlder probe is a serial second round trip that fetches a full row, and it re-runs on every tab switch.
  - Fix: return `hasOlder` from `messages.window`.
- **P9 MED** `engine/db/messages.ts:49-98` (`annotateLegacySteers`)
  - Problem: loads every turn on every window read.
  - Fix: bound it to the window's ord range, or migrate once.
- **P10 MED** `engine/workspace/service.ts:4187-4198`, `engine/files/legacy-attachment-migration.ts:34-39`
  - Problem: a regex runs over multi-MB payloads on every read.
  - Fix: a per-chat migrated flag.
- **P11 MED** `agent-history-client.ts:66-87,181-196`
  - Problem: the payload is JSON-in-JSON with a double parse on the main thread.
  - Fix: embed the JSON for local reads, or decode in a worker; stub huge tool outputs and load them on demand.
- **P12** `state/workspace-store.ts:2472-2478`
  - Problem: the boot IndexedDB prefetch covers only `activeChatId`.
  - Fix: prefetch every pane's active chat.
- **P13** There are no renderer `performance.mark`s for boot, cache paint, bridge, authoritative window and first transcript paint. **Add them first**: every perf PR reports against them.
- **P14 MED** `features/agent/renderers/syntax.ts:64,718-737`, `highlighted-code.tsx:88-91,113`
  - Problem: Shiki warms on the main thread at idle with a 2 s timeout, so it runs during slow boots. Two Shiki instances are loaded, and code up to 50 kB is highlighted synchronously.
  - Fix: warm after first paint, keep the sync limit at ~4 KB with the worker above that, and consider dropping the main-thread instance.
- **P15** `features/agent/markdown.ts:1-8`, `renderers/text-message.tsx:212-234`
  - Problem: marked + DOMPurify run on every mount.
  - Fix: a bounded LRU keyed by id plus a hash.
- **P16** `turn-footer.tsx:533-539`
  - Problem: one `turnGet` IPC per revealed footer.
  - Fix: a batched `turns.getMany`.
- **P17** `vite.config.ts:266-273`, `renderer/main.tsx:15`
  - Problem: no lazy chunks, so Design and Review code is parsed before the transcript paints.

## M — Memory and re-renders
- **M1 HIGH** `shell/conversation/chat-deck.tsx:44,209-229`, `turn-container.tsx:95-98`
  - Problem: 12 retained views keep every revealed turn's DOM for life, bounded by count only.
  - Fix: re-defer far turns when a view hides, and cap the deck by bytes or DOM size.
- **M2 MED** `agent-chat.tsx:2903-2908`, `sessions-store.ts:525`
  - Problem: `historyExpanded` is trimmed only at the bottom, so a hidden chat scrolled up keeps its paged history and streams into it uncapped.
  - Fix: apply `bottomTrimPatch` on hide or evict.
- **M3 MED** `state/local-transcript-cache.ts:62-63,118-140,726-731`
  - Problem: the 16 MB budget is counted in UTF-16 characters (real heap is ~2× or more), and the memory tier stores unshortened messages.
  - Fix: store `storedMessage` in memory too, with a real byte estimate.
- **M4** `app-sidebar.tsx:862-863` → `prepareChatView`
  - Problem: hovering mounts a full hidden ChatView (transcript plus TipTap) and can evict a real chat.
  - Fix: warm data only on hover; mount on pointerdown.
- **M5 MED** `agent-chat.tsx:4693-4729`
  - Problem: `surfaceActive`, `provisionalTranscript` and `scrollEl` sit in `shared`, so every tab switch re-renders all turns of both chats.
  - Fix: move them to context or selectors.
- **M6 MED** `agent-chat.tsx:428-435`
  - Problem: 12 AgentChat instances subscribe to the raw `activeChatId` and three other values.
  - Fix: subscribe to derived booleans.
- **M7** `agent-chat.tsx:525-590,2917-2957`
  - Problem: full-window recompute (grouping, baselines) on every chunk.
  - Fix: regroup only the tail turn.
- **M8** `turn-container.tsx:131-145`
  - Problem: deferred turns still run `usePromptSender` (about 5 subscriptions each).
  - Fix: skip it while deferred.
- **M9** `checkpoint-rail.tsx:187-203,336-341`
  - Problem: `querySelectorAll` plus N `getBoundingClientRect` on every chunk.
  - Fix: cache the tops.
- **M10** `turn-container.tsx:104-111`
  - Problem: one IntersectionObserver per turn.
  - Fix: share one per scroll root.
- **M11** `zeros-engine.ts:3841,3865`, `chat-view.tsx:516-525`
  - Problem: provider resume and the whole-checkout Git warm compete with first paint.
  - Fix: run them at idle after paint.

Existing harnesses:
- `pnpm test:ui-smoke --scenario=composer-send-failures` (includes `scripts/ui-smoke-local-transcript-paint.mjs`)
- `node apps/desktop/src/renderer/harnesses/renderer-memory-profile.mjs`
- the engine `boot-phase-timer`
- `electron/boot-trace.cjs`

Missing: an end-to-end measure of cold restart → authoritative paint for a byte-heavy chat, a test for windows over 16 MB, and a deck byte-budget test.

## L — Loading flashes, layout shift, transient text
Shared pieces to reuse:
- `SkeletonLine` (`shared/ui/primitives/skeleton.tsx`)
- `KeyedAsyncCache` (`shared/lib/keyed-async-cache.ts`)
- `stabilizePrIslandState` (`shell/pr/pr-status-stability.ts`)
- `getPrIslandLastState`
- the Review snapshot store (`review-data.ts`)

Review:
- **L1 H** `shell/workbench/tabs/review-model.ts:492` → `review-overview.tsx:472`
  - Problem: "Checking mergeability…" replaces a confirmed status for up to about 60 s, with no stability mask and no re-probe.
  - Fix: reuse `stabilizePrIslandState` per head/base pair; on a cold read, `PrStatusLoadingCard`.
- **L2 H** `shell/pr/pr-status-island.tsx:885-889` → `pr-status.ts:473-494`
  - Problem: "Branch is up to date" shows before GitHub has loaded, then flips.
  - Fix: require `githubLoaded`.
- **L3 H** `review-timeline.tsx:121-160`, `review-model.ts:257-283`
  - Problem: Activity paints the "opened" row, then reflows as commits, checks and threads arrive.
  - Fix: cold until settled, then render once.
- **L4 M/H** `review-tab.tsx:788-797` (`error={null}`), `review-changes.tsx:106-129`
  - Problem: a false "No changes vs base" next to the error banner.
- **L5 M** `review-overview.tsx:332-333,352-358`
  - Problem: sub-tab counts and the Checks glyph insert late, so the tabs slide.
  - Fix: reserve fixed-width slots.
- **L6 M** `review-overview.tsx:728-764`
  - Problem: Reviewers pop in and "Requested" swaps to verdicts.
- **L7 M** `review-comments.tsx:195-205,267`
  - Problem: the list is retained only when complete, and a one-off incomplete poll inserts a ~24 px line.
- **L8 M** `review-comments.tsx:43-55` vs `:224-233`
  - Problem: a three-row skeleton settles into a one-line empty state.
- **L9** `review-surface.tsx:56-66,96-131`
  - Problem: the host is guessed as github.com before the remote resolves, so the view remounts.
- **L10** `review-overview.tsx:266-310` and `review-tab.tsx:874-910`
  - Problem: the pending shell's header renders in the body, while the loaded header renders in the toolbar, so the banner jumps.
- **L11 M** `pr-status-island.tsx:953-958`, `pr-status.ts:450-456`
  - Problem: the Changes PR row shows invented placeholder text, and "Checking mergeability…" shows after a push.

Changes:
- **L12 H** `changes-diff-data.ts:131` → `changes-diff-viewer.tsx:300-357,572`
  - Problem: "Loading diff…" text for untracked and conflicted files, then a height jump.
  - Fix: a dim skeleton sized from the +/- counts.
- **L13** `changes-surface.tsx:1075-1083`
  - Problem: "Files Changed" becomes "N Files Changed".
- **L14** `changes-tab.tsx:1351`
  - Problem: a possible false "No changes" while a turn filter is active.
- **L15** `changes-scope-menu.tsx:248`
  - Problem: "Loading history…".

Run, Browser and Simulators:
- **L16 M/H** `terminal-tab.tsx:1249-1290` (call :991-997)
  - Problem: "Start {action}" shows before run statuses are known, then flips to "Starting…".
  - Fix: honour `runStatusesReady`.
- **L17 M** `browser-start-page.tsx:128-132,155-161`
  - Problem: "Looking for servers…" and a "Checking" label.
- **L18** `browser-tab.tsx:703-708`
  - Problem: "Connecting to the live browser…" and "Reopening the page…".
- **L19 M** `simulator-tab-model.ts:41`, `simulator-setup-model.ts:108-121`, `local-simulator-tab.tsx:546-560`
  - Problem: "Checking for Xcode…" flashes.

Chat and sidebar:
- **L20 M** `agent-chat.tsx:4843-4861`, `use-transcript-history-status.ts:64`
  - Problem: a "Loading conversation…" row after a 180 ms timer, a timer hiding a waterfall.
  - Fix: a geometry-true dim skeleton, or nothing.
- **L21** `composer-tools.tsx:283-300`, `composer-tool-groups.tsx:66-71`
  - Problem: a chain of three status strings in the tools picker.
- **L22** `shell/conversation/summary-contents.tsx:232-241`, `summary-git-status.tsx:248`
  - Problem: "Loading run actions…", and the Git rows grow in late.
- **L23 M** `features/team/organization-switcher.tsx:150-154`
  - Problem: "Loading…" shows, then the org name changes the width.
  - Fix: persist the last name, or show a skeleton.
- **L24** `chat-transcript-pills.tsx:232-235`
  - Problem: a spinner replaces the agent icon.

Other:
- **L25** `shell/resource-monitor.tsx:947-953`: a redundant spinner.
- **L26** `provider-information.tsx:192-200`: "Loading usage limits".
- **L27** `mcp-tools-section.tsx:36`: "Refreshing…" replaces the tool count.
- **L28** `local-storage-format.ts:95`: "Measuring…".
- **L29** `customize-extensions.tsx:366-370`.
- **L30** `design-workbench-surface.tsx:180-188`: "Checking Design directory…".
- **L31** `image-hover-card.tsx`, `diff-hover-preview.tsx`, `file-pdf-preview.tsx:248`, `file-word-preview.tsx:301`, `create-attachment-preview-panel.tsx:93`.
- **L32** `tab-status.tsx:108-109`: a 32 px engine banner inserts above the body (unconfirmed).

## I — Interaction feedback and motion hygiene
Clicks that await data:
- **I1** `shell/workbench/use-open-file.ts:251-276,283-293`
  - Problem: a file link opens only after IPC; a dead path does nothing.
  - Fix: open the tab immediately, and toast if the path is dead.
- **I2** `shell/dispatcher/dispatcher-modal.tsx:497-511`, `shell/create-workspace.ts:109-131`
  - Problem: Create workspace awaits two IPCs before anything shows.
  - Fix: show the pending row and "Setting up" on click.
- **I3** `agent-notifications-settings.ts:55-66`, `keep-awake-settings.ts:36-46`
  - Problem: switches disable and fade before they flip.
  - Fix: flip optimistically, as `workspace-api-access.ts:63-75` does.
- **I4** `changes-tab.tsx:1127-1176`
  - Problem: Discard leaves the row unchanged until Git returns.
  - Fix: dim it immediately.

Copy to clipboard:
- **I5** `conversation-header.tsx:175-180`
  - Problem: a false "Path copied" success.
- **I6** `message-hover-actions.tsx:46-54`, `code-block.tsx:51-58`, `turn-footer.tsx:561-569`, `worktree-missing-panel.tsx:43-52`
  - Problem: silent failures.
- **I7** `changes-diff-viewer.tsx:895-913`
  - Problem: Copy waits on a content load with no pending state.
- **I8** Inconsistent copy feedback: a 1500 vs 1200 ms icon swap, and toasts used in some places.
  - Fix: one `useCopyFeedback`: an inline icon swap for buttons, a toast only when the trigger disappears.

Motion hygiene:
- **I9** `composer-pills.tsx:268,475,539`
  - Problem: a 520 ms drop-in with a literal curve and no reduced-motion handling, on a frequent toggle.
  - Fix: ≤150 ms opacity plus 2–4 px, or remove it.
- **I10** No reduced-motion handling on `dialog.tsx:70,181-184`, `palette-dialog.tsx:41-42`, `sheet.tsx:54,79-87`, `jump-pills.tsx:34`, `use-resize-hint.tsx:57` or `context-gauge.tsx:159,235`.
- **I11** Layout-property animations: `context-gauge.tsx:235` (width), `design-files-pane.tsx:244` (height), `local-storage-panel.tsx:167` (flex-grow), `design-workspace-ui.css:941,1026` (bottom).
- **I12** Sonner toasts use 400 ms and `TOAST_SETTLE_MS 450` (`elements/toast.tsx:257-258`).
  - Fix: align with the tokens.
- **I13** No easing tokens.
  - Fix: add `--ease-standard` and `--ease-soft` next to the durations in `styles/zeros-tokens.css:248-251`, and tokenize `soft-motion.ts` (340/260/220 ms).
- **I14** Wrong or missing duration classes on colour transitions:
  - `composer-pills.tsx:58,65,258,508`
  - `composer-attachments.tsx:162`
  - `message-hover-actions.tsx:60`
  - `markdown-code-block.tsx:44`
  - `changes-tab.tsx:1653,1675`
  - `queued-messages-card.tsx:134,311`
  - `review-comments.tsx:250`
- **I15** `shell/sidebar-workspace-row.tsx:119`
  - Problem: the active row and hover share `--surface-hover`, so a click barely shows.
  - Fix: `bg-selected-bg` for active.
- **I16** `tab-strip.tsx:330-332`
  - Option: activate tabs on pointerdown (saves ~80–120 ms). (Needs You.)

## C — Copy and clutter (keep deadlines, data-loss and irreversibility facts)
Strings that tests assert must be updated together with those tests:
- `ui-smoke-turn-changes.mjs`
- `cloud-retention*.test.ts`
- `workspace-header.test.ts`
- `cloud-workspace-details-start.test.ts`
- `update-notifications.test.ts`
- `simulator-notices.test.ts`
- `simulator-actions.test.ts`
- `ui-smoke-simulator-tab.mjs`
- `ui-smoke-app-sidebar-regressions.mjs:461`
- `agent-notifications-setting.test.ts`
- `unified-settings-page.test.ts`
- `local-storage-format.test.ts`
- `ui-smoke-local-storage.mjs`
- `project-page.test.ts`
- `ui-smoke-folder-workspace.mjs`

**C-A chat and composer:**
- `queued-messages-card.tsx:122` "Send now (may restart the agent and stop background tasks)" → "Send now · stops background tasks"
- `question-card.tsx:461` → "Dismiss"
- `agent-chat.tsx:1278` → "Next reply may be slower and cost more."
- `turn-footer.tsx:903-904`: remove the captions.
- `authentication-notice.tsx:34` → "Sign in to {name} to continue."
- `turn-footer.tsx:917-919` → "Removes this turn and later ones. You can undo."
- `turn-footer.tsx:616,686-687`: shorten.
- `agent-chat.tsx:3580,4545`, `sessions-provider.tsx:1958-1959`, `chat-selection.ts:152`: shorten the send-failure toasts.
- `summary-git-status.tsx:89`: "The engine is reconnecting" → "Reconnecting…"

**C-B workbench, simulators, browser, resources:**
- `terminal-tab.tsx:1332`, `setup-tab.tsx:766,817`: remove.
- `terminal-tab.tsx:1152-1155` / `setup-tab.tsx:771-775` → "Last run passed" / "Last run stopped"
- `browser-tab.tsx:712,715` → "Browser session closed" / "No page open"
- `browser-tab.tsx:1839-1891,2864`: drop implementation detail.
- `simulator-setup-screen.tsx:130,133-134` → "Attach a simulator", and remove the paragraph.
- `simulator-notices.ts:32,47,55,116`: shorten.
- `simulator-tab.tsx:45` → "Simulators need a Local workspace."
- `simulator-setup-model.ts:60,153` → "Comes with Xcode." / "Comes with Android Studio."
- `resource-monitor.tsx:293-301,361` (the 50-word chart tooltip) → "Share of this Mac, last 5 min"
- `archive-actions.ts:715` → "A local snapshot is kept."
- `dashboard-page.tsx:769`: remove.
- `update-notifications.tsx:141`: remove; `:154` → "Restarts to update when you're away."

**C-C settings, repository and dialogs:**
- `settings-page.tsx`:
  - :1987 → "Get releases early."
  - :1143 remove
  - :1382/1399/1413 remove
  - :1351 → "Local workspaces are shared by all accounts."
  - :1728/1805/2046 remove
  - :1894 → "Chats and snapshots stay."
  - :1966/1976/1956 shorten, dropping "GPU"
- `agent-notifications-setting.tsx:18`
- `agent-control-rollout.ts:36,40`
- `terminal-history-setting.tsx:33,44`
- `local-storage-*`
- `repository-behavior-settings.tsx:63-80`: remove the hints that restate labels.
- `repositories-panel.tsx:1275,1796,1674,902`
- `project-page.tsx:153`
- `repository-icon-dialog.tsx:318-321`: remove.
- `publish-to-github.tsx:209-213` → "Pushes this branch to a new private repo."
- `no-folder-panel.tsx:69-71`, `agent-removed-panel.tsx:54-57`, `worktree-missing-panel.tsx:136-139`, `dashboard-page.tsx:962-965`: shorten, keeping the loss warnings.
- `archive-actions.ts:493,1043,1115,1225,437`: drop "engine/metadata/worktree".
- `pr-auto-commit.ts:160,168` → "Commit timed out and may still land. Check Changes before retrying."
- `review-checks.tsx:76` → "No checks yet"; `review-timeline.tsx:157` → "No activity yet"
- `dispatcher-composer.tsx:111`
- `required-update-screen.tsx:136-137`

**Cloud-only copy** (`cloud-retention-copy.ts:17-19,39,50`, `cloud-workspace-details.tsx:106` "Sleeps after 15 minutes…") is shared with cloud, so change it in the same style and keep the dates and the loss warning.
