# Zeros for iOS

The iOS team owns this native SwiftUI app, its ZerosCore Swift package, versions,
signing and distribution. The offline workspace graph is available in Debug
with the launch argument `-fixture-account`, and in previews and UI tests.
Home sorts loaded workspaces by recent activity (or creation) without changing
the server’s cursor. Personal filters its single mixed 200-row snapshot locally.
New Workspace creates a workspace in one of the organization's repositories and
sends its first message.
Release builds compile out the fixture transport and bundle no `Fixture*.json`;
`check_release_sign_in.py` fails a Release app that carries either. ZerosCore models the
cloud API; the app owns shared observable stores and a navigation path per window.

To try the transcript, install the unzipped **Debug Alpha Simulator** app with
your iPhone simulator booted:

~~~sh
xcrun simctl install booted Zeros.app
xcrun simctl launch booted build.zeros.ios.alpha -fixture-account
~~~

Open Example workspace: it opens on the chat you read last. Tap a group of steps to
see them, and the title to change to another chat. The fixture account answers from
files in the app: what you send there reaches no server.

Add `-session-sample <name>` to open one made-up chat, such as `finished`, `composer-35`
or `asks-45`; the numbers are those of the design's frames. `SessionSample` finds them,
and every part of the screen has its samples in a file of its own.
Release builds do not enable the fixture account.

### Native design foundations

Launch a Debug build with `-design-gallery` for offline type, symbols, adaptive
colors, activity leads, contextual glass controls and a 500-row stress list.
The gallery bypasses account initialization; no Release route opens it.
The gallery menu switches specimens. Both the Workspaces and Search controls
and the compose action are interactive fixtures, not live mutations.

Generate the native catalog with `python3 apps/ios/Tools/design-colors.py`
from the repository root. Append `--check` to verify the assets and AA text
pairs. Use green/red text for small diff counts, not the graphical diff accents.
Geist Mono comes from the desktop’s pinned Fontsource package: the Latin
variable font converted to TrueType, plus its light instance for branch labels.
Both fonts ship with the SIL OFL notice. Provider names are text. To regenerate the original symbol masters, run
`swift Tools/design-symbols.swift` from the iOS directory.

Icons drawn from Lucide, the desktop's icon set, are `lucide-<name>` symbols, plus
the `z-archived` and `z-tool-*` symbols. `Tools/lucide-symbols.json` lists them and
maps SF Symbol names to their Lucide equivalents. Back, share and other system
controls stay SF Symbols. After `pnpm install`, regenerate them from the root with
`python3 apps/ios/Tools/lucide-symbols.py` (it needs `pip install picosvg==0.23.0`).

Each channel has its own Icon Composer icon: `App/AppIconAlpha.icon` for Zeros Alpha
and `App/AppIcon.icon` for Zeros. Both use the desktop's graphite tile and Zeros mark,
in orange for Alpha and white for Production. iOS draws the dark, clear and tinted looks
from these layers. Regenerate them with `python3 apps/ios/Tools/app-icons.py`, and add
`--check` to verify them.

`App/PrivacyInfo.xcprivacy` declares a reason for each required-reason API the app
calls. `python3 apps/ios/Tools/privacy-manifest.py` fails when shipped Swift calls one
that has no reason, and, given built `.app` paths, when an app lacks the manifest.

The desktop puzzle model is the oracle for the Swift starting cells and timed
moves. Regenerate the synthetic fixture from the root with
`pnpm exec tsx scripts/__tests__/fixtures/ios-puzzle-vectors.ts`. Nothing in
the app build imports the generator. Row owners supply a confirmed state and
a visibility flag for retained tabs, and include the lead's state in the
row's accessible label. Pull-request state never colors a workspace lead.

The core tests use synthetic JSON fixtures built from the server schemas, not
captures from Alpha or Production. The initial envelopes were exercised with
in-process handlers backed by stub data. Edge cases, including future enum
values, are hand-built. Check fixtures against the handler **and** its store
serializer when a wire shape changes. Never use live account data or headers.
Proposed catalog and favorites types are not endpoints.

`ServerContractTests` writes down each request the app sends and what it can't
read the answer without, in `AppTests/ServerContract.json`. The control plane's
own tests replay their copy, `apps/control-plane/src/client-contracts/ios-next.json`,
so a server change that breaks the app fails there. After changing a request or a
response model, give `AppTests/ServerAnswers.json` a value for anything new, run
those tests with `TEST_RUNNER_UPDATE_CLIENT_CONTRACT=1`, and copy the file over.

The fixture repository picker mirrors `GET /v1/cloud-v2/organizations/:org/computer/repositories`
(`apps/control-plane/src/cloud/routes.ts:470–517`). A missing Computer, an empty
list, and a project-backed row with no default branch are distinct. Project ID,
level and ready-copy state stay with the selected row. The fixture
answers creates and sends itself.

A fixture link uses the installed bundle ID as its scheme:
`<bundle-id>://workspace/<organization-uuid>/<workspace-uuid>`. Opening one
requires organization membership and a scoped detail read, not a list match.
A team-owned document or a 409 `team_ownership_required` shows a read-only
destination; a separately authorized session list remains readable.

### Native sign-in

Native credentials and fixture workspaces never mix. With native sign-in enabled,
the app uses the account confirmed by `GET /v1/me` to open live workspace,
repository, session, prompt and transcript reads. Only Release-Alpha, the
TestFlight archive configuration, sets `ZEROS_AUTH_CONDITION=ZEROS_NATIVE_SIGN_IN`.
Production and both Debug configurations leave native sign-in off.
The `ZerosWorkOSClientID` Info.plist key expands the per-channel **public**
WorkOS application ID. Alpha has its own ID; Production is empty. An
unconfigured build shows “Sign-in isn't available in this build”.

The start URL is `https://app[-alpha].zeros.build/auth/ios`. Register the hosted
`/auth/ios/callback` redirect in WorkOS, **not** the custom scheme. A
non-ephemeral ASWebAuthenticationSession captures `zeros-ios-alpha` or
`zeros-ios`; neither belongs in CFBundleURLTypes. State and the S256 verifier
exist only in memory, are consumed once, and expire in ten minutes. Code
exchange and refresh go directly to WorkOS. Decoded JWT claims are scheduling
and consistency hints, not proof of access. The Zeros account UUID comes from
the authenticated control-plane response, not the WorkOS subject.

A state-matched provider denial ends sign-in without an exchange or retry.
The app cannot see the start page’s HTTP status. Dismissing the browser is
silent; a denial, or a browser deadline without a callback, shows “Sign-in
didn’t finish” without making another request.
If the API rejects the iOS client ID at account binding, the app shows “Sign-in
isn't available yet” and discards the credentials without a refresh, snapshot or
revoke. If the account waits for its deletion (`account_deleted`), the app reads
`GET /v1/account/deletion` and offers to restore it; the session stays in memory
only, and signing out revokes it.

Every authenticated API request carries the client channel and marketing version.
A 426 stops reads, refresh retries and the events stream. A popup over the saved
Home opens TestFlight on Alpha or App Store updates on Production.
An update does not clear Keychain. If the initial account check was gated, the
replacement build must bind the retained session via `/v1/me` before opening data.
In Debug, the organization menu’s **Request counts** shows cumulative counts
by screen; logs contain only the route template, status, duration and byte count.

Revocation hints on the foreground auth stream and the 4001/4002 hook for the future account socket
request a fresh grant before checking the snapshot. A close or an event is
not proof of revocation. Only one fresh account-deleted response or two
session-revoked responses to that same bearer clear the account. Backgrounding
allows a short grace period before closing the events stream; transient failures
retain cached data. Resume uses the last complete event ID. Clean reconnects
do not refresh the catalog or snapshot, and the app does not poll either one.

| Channel | Keychain access group | App Group, with the share extension only |
| --- | --- | --- |
| Alpha | `$(AppIdentifierPrefix)build.zeros.ios.alpha.shared` | `group.build.zeros.ios.alpha` |
| Production | `$(AppIdentifierPrefix)build.zeros.ios.shared` | `group.build.zeros.ios` |

Use one generic password (service `build.zeros.ios.auth`, account `session.v1`)
in that channel's Keychain group. Its record stores the bound Zeros account
and environment, provider subject/session ID and current refresh credential.
Current/all sign-out refreshes once if the bearer is near expiry or the
server returns 401. On network failure, HTTP 408/429/5xx, or a transient refresh
failure, it atomically moves the credential to the pending-revoke slot with
the requested scope; it cannot restore a login. A refused refresh
(`invalid_grant`) clears the dead session without scheduling a retry.
The next launch claims one revoke attempt, refreshes to get a bearer for that
same session, and discards the pending credential regardless of the outcome.
The access token is memory-only. Items are add-or-update, non-synchronizable
and `AfterFirstUnlockThisDeviceOnly`. Do not put credentials in an App Group.

Future notification and Live Activity extensions share the same Keychain
group. The App Group holds the titles of the last 50 chats of the signed-in account
and what waits to be sent from the share extension (`SharedInbox`), never a sign-in;
its entitlement comes with the extension (see **Share extension**). Push payloads contain IDs,
state, event kind, timestamps and counts, not titles. Once push ships, delete
registrations before revoking; fence writers and purge the title index along
with ChatCache on sign-out.

All tests use scripted requests. No real sign-in in development or CI. Arun
runs the first Alpha sign-in on TestFlight: sign in separately in Safari and
the app and verify both sessions keep working with distinct IDs. Builds sent
beyond Arun’s devices must include live transport and minimum-version enforcement.

### A test server on this Mac

A Debug build started with `-zeros-test-server https://127.0.0.1:<port>` runs the real
native account and live reads against that one server. No other address is taken, and
with a wrong one the app stops instead of using a real server.
`-zeros-test-code <code>` chooses who signs in: Continue skips the sign-in page and
exchanges that code (default `test`).

- The app keeps naming the Alpha hosts (`api.workos.com`, `api-alpha.zeros.build`), and
  the server must name itself so too, for example in a relay address. Only the
  connection goes to this Mac; `X-Forwarded-Host` says which host was meant.
- The WorkOS application is `client_zeros_test_server`, also in the access token's
  `client_id`.
- The server needs TLS with a certificate for `IP:127.0.0.1` that the simulator
  trusts: `xcrun simctl keychain booted add-root-cert <certificate>`.
- The sign-in and saved copies lie in their own folder (`TestServer` in Application
  Support) and outlast a launch. Delete the app to start afresh.
- Pictures from the web are still loaded from their own addresses.

`check_release_sign_in.py` fails if a release build contains the argument.

### Mobile cloud wire contracts

The following sources are relative to `apps/control-plane/src/cloud/`. The app
does not import them; the Swift fixtures exercise these boundaries offline.

| Read or action | What the mobile client can rely on | Server source |
| --- | --- | --- |
| Transcript history | Open or reset with one tail range using the advertised count (at most 500 rows). If a legacy list omits the count, learn it from `messages.since(0)`; revision zero can still have mirrored rows. Page earlier on demand. Keep the separate unindexed turn opening. Merge only at the held revision and count; reconcile a newer page with one `messages.since` first. If since overtakes the page, discard it and plan missing rows from the updated snapshot. | `history.ts:144-154`, `history-cache.ts:20-62` |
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

## Share extension

`ShareExtension/` is **Zeros** in the share sheet of other apps. It leaves what you share in the App Group, and the app
sends it when it opens. The extension never signs in: the refresh token works once, so a second user of it would sign
the app out. It also can't open the app, as Apple gives share extensions no way to.

Its target is in `project-share.yml`, which `project.yml` includes only with `ZEROS_SHARE=YES`. Without it the project is
the same as without the extension, since a device build can't be signed before the App Group and the extension's App ID
exist at developer.apple.com. To try it in a simulator, which needs neither:

```sh
ZEROS_SHARE=YES xcodegen generate
gh workflow run ios.yml --ref <branch> -f share=true -f tests="ZerosUITests/ShareExtensionTests"
```

Once they exist, write `enable: YES` in `project.yml` in place of `enable: ${ZEROS_SHARE}`. The next TestFlight run
makes the two new profiles by itself. Don't switch it on before the app sends what waits (`SharedInbox.messages`): until
then a shared message would only lie there.

## Install the simulator build

The **iOS Simulator** lane tests the core on macOS, runs the app and UI tests on
the named simulator, builds both Release configurations, and uploads Release-Alpha. Download its
**ZerosAlpha-Simulator** artifact, extract the app ZIP, and drag **Zeros.app**
onto a booted iPhone simulator on an Apple silicon Mac. Or use:

```sh
xcrun simctl install booted Zeros.app
xcrun simctl launch booted build.zeros.ios.alpha
```

The full workflow uses eleven runners for app changes on `main` and before a TestFlight upload.
The `builds` runner runs the Swift package and app unit tests, builds both release channels and uploads `ZerosAlpha-Simulator`.
Each of the ten UI runners uses its own simulator for keyboard and clipboard isolation and uploads `ios-screenshots-<part>`.

- `composer` covers the message field and New chat. `session-composer` covers composing in a chat, menus and field choices.
- `chat`, `questions` and `flows` cover chat screens, questions and navigation.
- `chat-flows` covers reading and answering in a session, context and trouble cards. `sending` covers sending, queueing and stopping.
- `new-session` covers New session. `new-start` covers project selection, starting a session and external entry.
- `rest` picks up every UI suite outside those nine lists, including new suites.

Before merging, run the same steps on a Mac or start the workflow on the branch. To run selected tests on one runner, use

```sh
gh workflow run ios.yml --ref <branch> -f tests="ZerosUITests/LaunchTests ZerosTests"
```

## Distribute Alpha through TestFlight

After merge, Arun selects **Run workflow** on [iOS Alpha TestFlight](https://github.com/Withso/zeros/actions/workflows/ios-testflight.yml)
with **main** selected. The unsigned simulator lane must pass first. Arun then
approves the **ios-testflight** environment for that run. Only the upload job
enables device signing: it archives **Release-Alpha** and uploads to **Zeros Alpha**
(`build.zeros.ios.alpha`) using an App Store Connect API key and automatic signing.
It never submits an app for review or uploads the Production bundle.

To check the archived app's metadata and compiled sign-in path without credentials, run from this directory:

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
App Store Connect. Testers install **Zeros Alpha** in TestFlight. Pushes to
`main` use the unsigned simulator workflow only.

The control plane's tests also replay what the uploaded builds ask of it. After an
upload, copy `ios-next.json` of the uploaded commit to
`apps/control-plane/src/client-contracts/released/ios-0.1.<build number>.json`, and
keep the newest two.

Automatic signing on a fresh runner may create a new **Apple Development**
certificate for each archive. Apple limits the number of active certificates.
After the first two dispatches, check the team's certificate list. If it grows,
switch to unsigned archives with cloud-managed distribution signing at export.
