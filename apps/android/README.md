# Zeros for Android

The Android team owns this native app, written in Kotlin with Jetpack Compose, and its versions, signing and
distribution. It is a client for cloud workspaces. The app signs in and shows the list of an organization's workspaces.
Opening one is being built.

## Parts

| Part       | Holds                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`     | What the server sends, what the app decides from it, and the sign-in. Plain Kotlin, no Android.                                                                 |
| `cloud`    | The network, the file that keeps the sign-in, and one database for each account.                                                                                |
| `design`   | The colors, the type, the mark with its start animation, and the controls that screens share. A test compares the colors with `styles/tokens/base.tokens.json`. |
| `home`     | Home and Search of a signed-in person, with their menus.                                                                                                        |
| `composer` | The message field of a session, and what gets into it: photos and files, things from other apps, and the voice.                                                 |
| `session`  | An open workspace: its messages, what stands above the field, and its menus and sheets.                                                                         |
| `app`      | The application `build.zeros.android.alpha`, named Zeros Alpha, with the screens around the sign-in.                                                            |

Each group of screens is a part of its own, as `home` is. A new part comes with its first content. Every part but `app`
declares every public name (`explicitApi`), so what it offers to the others is a decision.

Nothing here depends on another app's code. Some inputs are shared: the design tokens, the recorded server replies in
`apps/ios/Tests/ZerosCoreTests/Fixtures`, and the boards of the working mark in `apps/ios/AppTests/PuzzleVectors.json`.
Both phone apps are tested with the last two. The rules for attachments are compared with those of the desktop in
`packages/protocol/src/attachment-policy.ts` and `long-paste.ts`. A change to any of them also runs the Android checks.

## Build and test

You need Java 21 or newer and the Android SDK, with `ANDROID_HOME` naming its folder. Gradle downloads the rest.

```sh
cd apps/android
./gradlew :app:installDebug                                     # on a connected phone or emulator
./gradlew checkStyle test lint                                  # needs no phone
./gradlew :app:android17DebugAndroidTest                        # starts its own emulator; also android12
```

`./gradlew fixStyle` corrects the style. Compiler warnings are errors. When the compiler fails without naming the
warning, add `-PshowWarnings` to print it.

`.github/workflows/android.yml` runs all of this on every change, builds the release app with R8, and tests on Android 12
(the oldest version the app supports) and Android 17 (the version it is built for). It keeps the pictures the tests take
for 14 days.

### With a test server

A debug build can use a test server on your computer instead of Alpha. No such server is part of this repository yet.
Each emulator or phone signs in as a person of its own, so two of them show two people side by side. `-s` names one when
several are connected:

```sh
adb -s emulator-5554 reverse tcp:8790 tcp:8790
adb -s emulator-5554 shell am start -n build.zeros.android.alpha/build.zeros.android.TestServerActivity \
  --es server http://127.0.0.1:8790 --es person ada
```

Without `--es server` the app goes back to Alpha. Both ways the last sign-in ends first. `adb reverse` is needed because
Android 17 keeps apps from `10.0.2.2` and the local network without a permission that this app doesn't ask for.

The server takes every request of the app over plain HTTP. The `Host` header still says whom it was meant for:
`api-alpha.zeros.build`, `api.workos.com`, or `app-alpha.zeros.build` for the sign-in page. That page, `/auth/android`,
gets the `person` too and answers at once with a redirect to the app's callback. All of this lives in `app/src/debug`, so
a release build has none of it.

## Google Play

**Android Alpha for Google Play** (`.github/workflows/android-play.yml`) runs after every change of this folder on `main`,
and can be started by hand. It repeats the checks, builds the bundle, signs it, and puts it on the internal testing
track, never on another one. Each run gets its own build number, 1000 plus the number of the run. The signed file also
stays with the run for 7 days.

`upload-to-play.mjs` stores no key: Google trusts only this repository's jobs on `main` in the environment
`android-play`, and only with the right to release to testing tracks. Two variables of that environment name the
Google side, `PLAY_IDENTITY_PROVIDER` and `PLAY_SERVICE_ACCOUNT`. Google wants the first bundle of a new app uploaded in
the Play Console. Until the app was reviewed there once, it may also take uploads only as drafts. The run then says so,
and one press in the Play Console releases the build.

The signature only tells Google Play who uploaded the file. Google holds the key that signs the app people install, so a
lost upload key can be replaced there. `ANDROID_UPLOAD_KEY`, a secret of that environment, holds the private key and its
certificate, both as PEM. Only the job that signs sees it, on a machine where neither Gradle nor any library runs.

## Rules

- A value from a list the server can extend is a `ServerValue`: an unknown one is kept as sent and never guessed.
- Placement is part of `WorkspaceAddress`, so saved data and routes stay valid when more than Cloud opens. A workspace
  with another or an unknown placement is shown as not available, and nothing is sent to it.
- The credential that renews a sign-in works once. Only `AuthSession` uses it, one step at a time, and saves the new one
  before anything else happens.
- The server says what changed, never how, and `LiveConnection` passes that on. Whoever shows it reads it again. What an
  agent is doing is either said by the server or not known, and not known is never shown as idle.
- `core` compiles against Java 8's library, because Android 12 has only parts of the newer ones.
- What the app saves stays on the phone: it is excluded from backups and from transfers to a new phone.
- Everything one account saved lies in one folder, which goes when the account signs out. A change to a table needs a
  migration and the new file in `cloud/schemas`.
- The answer of the sign-in page reaches the app through an Auth Tab, or in a browser without one as a verified App Link.
  Never add a link scheme of the app's own for it, because any other app can claim the same one. The web address names the
  app and the fingerprints of Google Play's signing keys (`androidAppLinks`): a new key goes there before the first build
  that is signed with it.
- Unlike the secret-bearing sign-in answer, the Mac’s `zeros-alpha://create` link only supplies untrusted text for a local draft.
- Only the server's answer that this version no longer works shows the update card. A normal update never interrupts.
- Back leads one step up, through `ZerosBack` or `ZerosMenu`, which show where it leads while a finger swipes. A plain
  `BackHandler` shows nothing until it is too late to turn round.
- What is not finished stays behind a constant in `app/build.gradle.kts`, because every merge reaches the testers.
  `SENDS` is on in every build. Without it, what a person sends waits on the phone for a build that has it.
- The app is dark only. A light look has not been designed for the phone.

## Differences from iPhone

The iPhone app is the model for behavior, words and design. This table names what differs on purpose.

| Topic                       | iPhone                                     | Android                                                               |
| --------------------------- | ------------------------------------------ | --------------------------------------------------------------------- |
| Placement                   | Read as text; every workspace is Cloud     | Part of the address; anything but Cloud is not available              |
| Fields of a reply           | The whole workspace document               | Only the fields the app uses; the first screen that needs one adds it |
| Way back from the browser   | The app's own link scheme                  | A web address that Android has verified to belong to the app          |
| A sign-in under way         | Lives as long as the app runs              | Saved, because Android may close the app behind the browser           |
| Launch without a connection | Three tries, then what is saved            | One try, then what is saved                                           |
| Update required             | Opens TestFlight                           | Google Play's own update screen inside the app, else its page         |
| Way into the app            | The system's sign-in sheet                 | An Auth Tab of the person's own browser                               |
| Menus of Home               | Each menu is a card over the one before it | One menu changes its content, with an arrow back                      |
