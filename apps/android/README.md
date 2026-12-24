# Zeros for Android

The Android team owns this native app, written in Kotlin with Jetpack Compose, and its versions, signing and
distribution. It is a client for cloud workspaces. The app opens, signs in and shows who is signed in; the list of
workspaces follows.

## Parts

| Part     | Holds                                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`   | What the server sends, what the app decides from it, and the sign-in. Plain Kotlin, no Android.                                                                 |
| `cloud`  | The network, the file that keeps the sign-in, and one database for each account.                                                                                |
| `design` | The colors, the type, the mark with its start animation, and the controls that screens share. A test compares the colors with `styles/tokens/base.tokens.json`. |
| `app`    | The application `build.zeros.android.alpha`, named Zeros Alpha, with the screens around the sign-in.                                                            |

A new part comes with its first content. `core`, `cloud` and `design` declare every public name (`explicitApi`), so what
a part offers to the others is a decision.

Nothing here depends on another app's code. Two inputs are shared: the design tokens, and the recorded server replies in
`apps/ios/Tests/ZerosCoreTests/Fixtures`, which both phone apps are tested with. A change to either also runs the Android
checks.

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

## The file for Google Play

**Android Alpha for Google Play** (`.github/workflows/android-play.yml`) is started by hand on `main`. It repeats the
checks, builds the bundle and, once the `android-play` environment is approved, signs it. The signed file stays with the
run for 7 days; the upload to Google Play is a separate step, done by hand. Each run gets its own build number, 1000 plus
the number of the run.

The signature only tells Google Play who uploaded the file. Google holds the key that signs the app people install, so a
lost upload key can be replaced there. `ANDROID_UPLOAD_KEY`, a secret of that environment, holds the private key and its
certificate, both as PEM. Only the last job sees it, on a machine where neither Gradle nor any library runs.

## Rules

- A value from a list the server can extend is a `ServerValue`: an unknown one is kept as sent and never guessed.
- Placement is part of `WorkspaceAddress`, so saved data and routes stay valid when more than Cloud opens. A workspace
  with another or an unknown placement is shown as not available, and nothing is sent to it.
- The credential that renews a sign-in works once. Only `AuthSession` uses it, one step at a time, and saves the new one
  before anything else happens.
- `core` compiles against Java 8's library, because Android 12 has only parts of the newer ones.
- What the app saves stays on the phone: it is excluded from backups and from transfers to a new phone.
- Everything one account saved lies in one folder, which goes when the account signs out. A change to a table needs a
  migration and the new file in `cloud/schemas`.
- The answer of the sign-in page reaches the app through an Auth Tab, or in a browser without one as a verified App Link.
  Never add a link scheme of the app's own for it, because any other app can claim the same one. The web address names the
  app and the fingerprints of Google Play's signing keys in `apps/web/lib/android-app-links.mjs`: a new key goes there
  before the first build that is signed with it.
- Only the server's answer that this version no longer works shows the update card. A normal update never interrupts.
- The app is dark only. A light look has not been designed for the phone.

## Differences from iPhone

The iPhone app is the model for behavior, words and design. This table names what differs on purpose.

| Topic                       | iPhone                                 | Android                                                               |
| --------------------------- | -------------------------------------- | --------------------------------------------------------------------- |
| Placement                   | Read as text; every workspace is Cloud | Part of the address; anything but Cloud is not available              |
| Fields of a reply           | The whole workspace document           | Only the fields the app uses; the first screen that needs one adds it |
| Way back from the browser   | The app's own link scheme              | A web address that Android has verified to belong to the app          |
| A sign-in under way         | Lives as long as the app runs          | Saved, because Android may close the app behind the browser           |
| Launch without a connection | Three tries, then what is saved        | One try, then what is saved                                           |
| Update required             | Opens TestFlight                       | Google Play's own update screen inside the app, else its page         |
| Way into the app            | The system's sign-in sheet             | An Auth Tab of the person's own browser                               |
