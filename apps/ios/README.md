# Zeros for iOS

The iOS team owns this native SwiftUI app, its ZerosCore Swift package, versions,
signing and distribution. This skeleton displays its channel name; it has no
sign-in, workspace data or network calls. ZerosCore models the cloud API;
the app target owns presentation.

The core tests use synthetic JSON fixtures built from the server schemas, not
captures from Alpha or Production. The initial envelopes were exercised with
in-process handlers backed by stub data. Edge cases, including future enum
values, are hand-built. Check fixtures against the handler **and** its store
serializer when a wire shape changes. Never use live account data or headers.
Proposed catalog and favorites types are not endpoints.

### Mobile cloud wire contracts

The following sources are relative to `apps/control-plane/src/cloud/`. The app
does not import them; the Swift fixtures exercise these boundaries offline.

| Read or action | What the mobile client can rely on | Server source |
| --- | --- | --- |
| Transcript history | Open or reset with one tail range using the advertised count (at most 500 rows). Page earlier on demand. Keep the separate unindexed turn opening. Merge only at the held revision and count; reconcile a newer page with one `messages.since` first. If since overtakes the page, discard it and plan missing rows from the updated snapshot. | `history.ts:110-116,146-150`, `history-cache.ts:7-11,33-62` |
| Workspace list | Request team sharing and code-point titles. Home uses `archived=exclude`; Archived starts its own `only` query. Follow each opaque cursor with the original filters. Personal organizations return an unpaged creator list, so filter their returned rows by archive state. | `team-sharing/contract.ts:13-19`, `team-sharing/store.ts:35-44,120-159`, `store.ts:903-912`, `routes.ts:158-163` |
| Shared workspace | Keep shared rows and use the returned execution and management permissions. Do not opt into team ownership. A 409 `team_ownership_required` hides actions without retry; authorized history can still omit `workspace`. | `team-sharing/store.ts:59-76`, `team-sharing/routes.ts:97-111`, `routes.ts:416-425` |
| Prompts GET | Without the chat-cache header, rows are everyone's prompts in the chat. Compare reply revisions before appending; never send the revision as a query parameter. | `prompt-status-query.ts:5-17`, `team-sharing/routes.ts:105-111` |
| Send | Persist the validated request's encoded bytes before the first send, and use them unchanged on retry. The hash includes `startedAt` (epoch milliseconds). A replay returns 200, a new receipt 201. | `prompt-contract.ts:10-45`, `prompt-outbox.ts:137-145,173-176`, `prompt-routes.ts:33-34` |
| Stop | A higher reply epoch ends the sent epoch, but does not prove this request cancelled anything. On conflict, reread the epoch and offer a new Stop; never retry it automatically. Workspace start/stop separately returns 202 for a transition or 200 for no change. | `prompt-outbox.ts:339-351`, `routes.ts:414-425` |

This directory is outside the pnpm workspace. No desktop, web, server or root
build consumes it. Mirror cloud API contracts at the network boundary, never by
importing or linking desktop, server, worker or shared TypeScript source. Local workspaces are not
part of this release.

## Build on macOS

The app requires iOS 26.0. CI uses Xcode 26.6, XcodeGen 2.49.0, Swift 6 language mode, and an iPhone 17
Simulator running iOS 26.5. We version the
small XcodeGen spec rather than an Xcode project so the targets, identities and
settings can be reviewed together. From this directory:

```sh
swift test
xcodegen generate
open ZerosApp.xcodeproj
```

| Scheme | Bundle ID | Run / debug | Profile / archive |
| --- | --- | --- | --- |
| Zeros Alpha | `build.zeros.ios.alpha` | Debug-Alpha | Release-Alpha |
| Zeros | `build.zeros.ios` | Debug-Production | Release-Production |

Run XCTest and XCUITest with **Zeros Alpha**. Both channels have Debug and
Release optimization; the scheme determines the channel name and bundle ID.
Set the marketing version and integer build number in `project.yml`
independently of desktop releases.

## Install the simulator build

The **iOS Simulator** lane tests the core on macOS, runs the app and UI tests on
the named simulator, builds both Release configurations, and uploads Release-Alpha. Download its
**ZerosAlpha-Simulator** artifact, extract the app ZIP, and drag **Zeros.app**
onto a booted iPhone simulator on an Apple silicon Mac. Or use:

```sh
xcrun simctl install booted Zeros.app
xcrun simctl launch booted build.zeros.ios.alpha
```

No device archive, TestFlight or App Store upload is configured. Device builds
and signing are disabled until the owner supplies Apple signing and approves
distribution.
