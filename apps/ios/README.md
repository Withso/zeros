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
