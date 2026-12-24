# iOS handoff: from the IOS app project to Zeros Design

Written 2026-12-15 by the IOS app project's main thread ("Build the iOS v1 for Alpha
TestFlight"). Zeros Design takes iOS over from here under the design-to-build workflow
(claude.ai/artifact/Euman1N6ELFdMiYP36YZBK). The incoming thread confirms this file in one
line and continues from it.

## Where things are

| What | Where |
| --- | --- |
| Branch | `claude/project-thread-ug0sbm` (not merged; see "Open PR") |
| Open PR | Draft PR Withso/zeros#2176 from this branch. Do not merge before Arun reviews the screens. |
| Approved design | Zeros Design V2 canvas, page `ios` (claude.ai/artifact/Ls8poNvfxaG9FeysdZPLuF). Boards iOS-22 Access, 23 Home, 24 New session, 14 Chat, 25 Send, 26 Settings, 28 Accessibility, 21 and 30–33 Decisions. |
| Review page | claude.ai/artifact/4AbWDBVh9jw4ctBLsd452j: every approved frame beside the app before and now, how each screen is built, send-flow findings. |
| 97 cropped board frames | Inside the review page's files (`img/board-<board>-NN.jpg`), and in the IOS app project's files at `ios-review/boards/` with captions in `caps.json`. |
| App screenshots | CI artifact `ios-screenshots` of every `ios` workflow run (14 days). Names start with `tour-`. |
| Screen tour | `apps/ios/UITests/ScreenTourTests.swift`. Add a `shoot(app, "<board>-NN-<state>")` for each new screen. |
| Review tooling | IOS app project files `ios-review/tools/`: `render.js` + `crop.js` (render canvas boards with Playwright, crop each phone), `pick.py` (pull `tour-*` shots out of an unzipped `ios-screenshots` artifact by its `manifest.json`), `gen.py` + `frames.py` + `page.html` (build the review page; `frames.py` maps each board frame to a tour shot and a status). |

Run the iOS CI on a branch: `gh api -X POST repos/Withso/zeros/actions/workflows/ios.yml/dispatches -f ref=<branch>`.
A run takes 35–45 min (job timeout 45). It runs SwiftPM tests, unit tests, UI tests with
`performAccessibilityAudit`, the screen tour, and both release builds.

## Merged for v1 (all squash-merged to main)

- 1947 iOS sends never inherit Mac command authority. 1948 app icons and Lucide symbols.
- 1987 M2 send: composer, durable send queue (GRDB `send_queue`), Stop, queue card.
- 1994 workspace revocation purge and account-stream freshness.
- 2009 M3 agent and model picker. 2078 M4 photo and file attachments (inline, 8 MiB request cap).
- 2084 Send now (steer). 2090 new session and new workspace. 2097 new-workspace attachments.
- 2100 queue rollback fix. 2103 durable create intent. 2109 iOS CI timeout 45 min.
- 2111 privacy manifest and check. 2112 stale and offline notices. 2114 Check again on no-org screen.
- 2116 Settings. 2120 organizations with cloud off. 2125 flaky UI test fix.
- TestFlight build 1005 (Zeros Alpha) uploaded from main on 2026-12-14 (run 49157490293, Arun approved).

## Done on this branch (drift-fix pass, not merged)

Why it drifted: screens were built for behaviour and the accessibility audit with stock SwiftUI
styles. `App/Design` tokens, Lucide icons and `PuzzleGlyph` were used only by the debug design
gallery, and no step compared screens with the boards.

- Chat: plain glass header (44 pt circles, title + chevron, working glyph), Sessions sheet as plain
  rows with model in Geist Mono, user bubble on surface.
- Tool rows: `App/TranscriptTool.swift` `ToolFace` ports the Mac's `event-meta.ts` (Read file ·
  N lines, Edit +a −r by line LCS, Run = description or one-line command with heredocs collapsed,
  Search "pattern", MCP, skills, web). Three or more steps fold into "Explored 2 files, ran 3
  commands · 12s".
- Markdown: headings, Geist Mono inline code, code blocks with language label and Copy, tables with
  header row.
- Home: every workspace in groups that fold, as the Mac's sidebar shows them, with the Mac's View menu
  as stacked cards (`App/Design/CardMenu.swift`: Apple's own submenus fold away after each choice),
  the "Plan, ask, build…" pill opening New workspace, and a bottom menu with Home and Search.
- Lists, workspace sessions, Settings (plain rows, red Sign out, version footer), New workspace
  (chips inside the glass card, agent chip beside +).
- Accessibility: hidden decorative images in circle buttons, 44 pt hit areas for code and table
  text, chips wrap instead of truncating, avatars and logos scale with text size.

## Send flow: edge cases found and fixed

A sub-agent traced the send path against the Mac (optimistic bubble at once; queued card only
when a turn runs or the workspace isn't ready).

- Fixed: the card counted the message being sent as "queued" (`SendCardStatus` now takes `held`).
- Fixed: "Waiting for agent" showed after accept even on a running machine (now only when the
  receipt's workspace state isn't running).
- Fixed: no message in the chat until the transcript reread. `SendCardStatus.outgoing` draws the
  bubble at once with "Sending…"; header shows working from the tap; card changes animate.
- Fixed: a message sent right after Stop was paused by Stop's answer (`stopFence`).
- Fixed: returning to the app rereads whether the last turn ended (`refreshDelivered` on resync).
- Fixed: leaving the app mid-send lost the answer and flashed "Delivery unconfirmed" for 3 s. The
  message stays "Sending…" while the phone reads whether it arrived (`ChatSender.confirming`); the
  warning shows only if that read fails.
- Open: a dropped live stream makes the phone treat a running agent as idle; the next message
  posts at once and the server queues it safely, but no "queued" card shows.
- Open: 401, 426 and 503 maintenance map to "never left", so the card says "Waiting for
  connection" while online. Needs its own outcome and copy.
- Open: no upload progress for photos (they ride inline). No "still waiting" hint after 60 s
  (the Mac has one). Possible brief double bubble after Stop: check on a device.

## In progress

- CI on the branch head (commit 5fa346ca, dispatched 2026-12-15 08:00 UTC). The run before it
  (49488090725, commit 9149c15c) failed 21 UI tests, all on findings the later commits address:
  table header hit areas, chips clipped, avatar and repository-tile Dynamic Type, the new-session
  test still expecting "No messages yet", and a "Long session" query that matched the workspace
  list row. Confirm the latest run is green; rerun failed jobs once for runner flakiness.
- The review page shows screenshots from commit 9149c15c. Regenerate it from the latest run's
  `ios-screenshots` once green: Home search moves to a top-bar circle and Settings to plain rows.
- Seen in those screenshots, not fixed: the scroll-to-latest circle sits over chat text; the
  "Paused after Stop" tour shot shows no card (the tour may shoot before it appears; LaunchTests
  asserts the card, so check the tour timing first).
- Arun's review of the review page, then iterate, then merge.

## Still different from the boards

- New workspace opens as a pushed page; the board draws a sheet over Home with repo, branch and
  Cloud chips.
- Lists lack the board's filter chips (All / per repository) and "Recently finished" section.
- No message footer (copy, share, retry; "Worked for 12s · 4 tools"), no voice input, no mic and
  waveform buttons in the composer.
- Questions show in the chat but can't be answered; approvals and plan reviews aren't built.
- No pull request / changes card in the chat. No start-of-session marker; the jump-to-latest
  button doesn't count new activity.
- A picture inside a repository, which the Mac shows, needs a server field (Decision 17). The phone shows the icon the
  organization set for everyone, else the picture of the GitHub account, else a letter.

## Open questions for Arun

- Review of every screen on the review page (frames marked Built, Partly built, Not built).
- Should New workspace become a sheet over Home as drawn?
- Support email address for Settings > Support (asked 2026-12-13, no answer yet).
- Whether he is the cloud owner who signs off shared server PRs.

## Parked App Store decisions (Production, after Alpha)

Decision numbers are stable on the canvas: 1 Sign in with Apple, 6 AI consent and "AI and data",
7 OpenAI titles, 12 delete account, 13 reports and email support, 14 Privacy and Terms pages.
After v1: 15 alerts, 16 light mode, 18 order. Decision 17 (the picture inside a repository) needs a server field.

## Known issues

- iOS UI tests are intermittent on slow GitHub macOS runners; one rerun of failed jobs usually
  passes. `auditNamingIssues` audits twice and fails only on findings still present after 1 s.
- Seen once: deep link to workspace 3333-aaaa then Back to Home hung the app. Not reproduced.
- Sign-out dialog can't be reached with the fixture account; check on a device.
- A workspace revoked while the app is closed keeps its transcript until sign-out.

## Rules that carry over

- No UI merge without Arun's review. TestFlight uploads only with his explicit go, each time.
- Merge iOS PRs only after `ios / simulator` and the required checks pass (squash, by hand).
- Cloud-only execution on iOS; never inherit Mac command authority (PR 1947). Keep durable message
  IDs, queue ordering, account isolation and credential protections. Fixture accounts and the
  design gallery stay in debug and test builds.
- Commits and PRs follow RULES.md §9: no Co-Authored-By trailer or agent session link.
