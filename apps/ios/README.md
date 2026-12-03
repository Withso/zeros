# Zeros for iOS

The iOS team owns this native SwiftUI app, its ZerosCore Swift package, versions,
signing and distribution. Both channels open the same offline fixture account.
Home sorts loaded workspaces by recent activity (or creation) without changing
the server’s cursor. Personal filters its single mixed 200-row snapshot locally.
New Workspace supports an editable draft and searchable repository selection;
sending, live sign-in and network transport are not enabled. ZerosCore models the
cloud API; the app owns shared observable stores and a navigation path per window.

The core tests use synthetic JSON fixtures built from the server schemas, not
captures from Alpha or Production. The initial envelopes were exercised with
in-process handlers backed by stub data. Edge cases, including future enum
values, are hand-built. Check fixtures against the handler **and** its store
serializer when a wire shape changes. Never use live account data or headers.
Proposed catalog and favorites types are not endpoints.

The fixture repository picker mirrors `GET /v1/cloud-v2/organizations/:org/computer/repositories`
(`apps/control-plane/src/cloud/routes.ts:470–517`). A missing Computer, an empty
list, and a project-backed row with no default branch are distinct. Project ID,
level and ready-copy state stay with the selected row. Only local text attachments
are offered; no upload, model catalog or create/send endpoint is invoked.

A fixture link uses the installed bundle ID as its scheme:
`<bundle-id>://workspace/<organization-uuid>/<workspace-uuid>`. Opening one
requires organization membership and a scoped detail read, not a list match.
A team-owned document or a 409 `team_ownership_required` shows a read-only
destination; a separately authorized session list remains readable.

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

The app targets iPhone only and requires iOS 26.0. CI uses Xcode 26.6, XcodeGen 2.49.0, Swift 6 language mode, and an iPhone 17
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
Set the marketing version in `project.yml` independently of desktop releases.
Simulator builds use the project build number; TestFlight uses its own sequence.

## Install the simulator build

The **iOS Simulator** lane tests the core on macOS, runs the app and UI tests on
the named simulator, builds both Release configurations, and uploads Release-Alpha. Download its
**ZerosAlpha-Simulator** artifact, extract the app ZIP, and drag **Zeros.app**
onto a booted iPhone simulator on an Apple silicon Mac. Or use:

```sh
xcrun simctl install booted Zeros.app
xcrun simctl launch booted build.zeros.ios.alpha
```

## Distribute Alpha through TestFlight

After merge, Arun selects **Run workflow** on [iOS Alpha TestFlight](https://github.com/Withso/zeros/actions/workflows/ios-testflight.yml)
with **main** selected. The unsigned simulator lane must pass first. Arun then
approves the **ios-testflight** environment for that run. Only the upload job
enables device signing: it archives **Release-Alpha** and uploads to **Zeros Alpha**
(`build.zeros.ios.alpha`) using an App Store Connect API key and automatic signing.
It never submits an app for review or uploads the Production bundle.

To rehearse the pre-export metadata check without credentials, run from this directory:

```sh
archive="$(mktemp -d)/ZerosAlpha.xcarchive"
xcodegen generate --spec project-testflight.yml &&
xcodebuild archive -scheme "Zeros Alpha" -configuration Release-Alpha \
  -destination 'generic/platform=iOS' -archivePath "$archive" CODE_SIGNING_ALLOWED=NO &&
python3 check-alpha-archive.py "$archive"
```

Run `xcodegen generate` afterward to restore the simulator project.

The build number is 1000 plus the workflow run number. Dispatch a **new run**
to retry; re-running an existing run cannot upload the same number again.
After Apple processes the build, select it for the intended tester group in
App Store Connect. Testers install **Zeros Alpha** in TestFlight. Pushes and
pull requests still use the unsigned simulator workflow only.

Automatic signing on a fresh runner may create a new **Apple Development**
certificate for each archive. Apple limits the number of active certificates.
After the first two dispatches, check the team's certificate list. If it grows,
switch to unsigned archives with cloud-managed distribution signing at export.
