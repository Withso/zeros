# Zeros for iOS

The iOS team owns this native SwiftUI app, its ZerosCore Swift package, versions,
signing and distribution. This skeleton displays its channel name; it has no
sign-in, workspace data or network calls. ZerosCore is the future home of the
cloud API client, models and stores; the app target owns presentation.

This directory is outside the pnpm workspace. No desktop, web, server or root
build consumes it. Mirror cloud API contracts at the network boundary, never by
importing or linking desktop or control-plane source. Local workspaces are not
part of this release.

## Build on macOS

Requires Xcode with an iPhone Simulator (iOS 17+) and XcodeGen. We version the
small XcodeGen spec rather than an Xcode project so the targets, identities and
settings can be reviewed together. From this directory:

```sh
brew install xcodegen
swift test
xcodegen generate
open ZerosApp.xcodeproj
```

In Xcode select **Zeros**, choose an iPhone simulator, and run or test. The
Debug configuration is **Zeros Alpha** (`build.zeros.ios.alpha`); Release is
**Zeros** (`build.zeros.ios`). Set the iOS marketing version and integer build
number in `project.yml` independently of desktop releases.

## Install the simulator build

The **iOS Simulator** lane tests the core on macOS, runs the app and UI tests on
an iPhone simulator, builds Release, and uploads the Debug app. Download its
**ZerosAlpha-Simulator** artifact, extract the app ZIP, and drag **Zeros.app**
onto a booted iPhone simulator on an Apple silicon Mac. Or use:

```sh
xcrun simctl install booted Zeros.app
xcrun simctl launch booted build.zeros.ios.alpha
```

No device archive, TestFlight or App Store upload is configured. Device builds
and signing are disabled until the owner supplies Apple signing and approves
distribution.
