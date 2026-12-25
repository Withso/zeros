# iOS: where the app stands

Checked against the code on 2026-12-24. `README.md` explains how the app is built, tested and
distributed; this file says what is finished, what is still open and how work goes on.

## How work goes on

- One category of screens at a time: Home, Sign in, then Session, New session, Settings and the rest. Each is drawn,
  approved by the owner, built exactly as approved, tested in the simulator, and checked by the owner before the next
  starts.
- The frames are in the design artifact "Zeros iOS & Android", page "iOS", in the places Proposed, Approved and
  Implemented. Colors, type, spacing and icons come from the "Zeros Design System". No screen is built before the owner
  has approved its picture.
- The app supports Cloud workspaces only and never inherits a Mac's command authority.
- A TestFlight upload needs the owner's yes each time. Pull requests follow RULES.md §9.

## Finished

- Sign-in: first screen, start animation, a notice for each way sign-in can end, an account waiting for its deletion,
  an organization without access, and the popup that asks for an update when a version stops working.
- Home: every workspace in groups that fold, the Mac's View options in Apple's menu, Search, pull to refresh with the
  Mac's loader, repository icons, one quiet notice under the bar, and changes made elsewhere shown at once.
- Chats: live transcript, sending through a durable queue, Stop, Send now, photos and text files, dictation, agent and
  model picker, cards for questions, approvals and plan reviews, a finished turn's changes and its pull request.
- New sessions and new workspaces with their first message. Unsent words survive closing the app; photos don't.
- Settings with sign-out of this device or of every session.
- A start without a network opens on the saved copy.

Home and Sign in follow the approved frames, with Apple's own bars, menus, buttons and glass: a frame shows what stands
where, and where Apple's part looks different, Apple's look wins. Don't draw a copy of a part iOS has. The other screens follow the boards of "Zeros Design V2", page `ios`,
until their category is approved again.

## Open faults

- While the live connection is away, a message to a working agent posts at once instead of waiting. The server queues it
  safely, but no "queued" card shows.
- While the server is in maintenance the send card says "Waiting for connection" although the phone is online.
- Photos show no progress while they upload. They are part of the message's request, at most 8 MiB together.
- Right after Stop a message may show twice for a moment. Seen once, not reproduced.
- A link to a workspace followed by Back to Home once hung the app. Not reproduced.

## Waits for something else

- A picture inside a repository, which the Mac shows as its icon, needs a field from the server. The phone shows the
  icon the organization set for everyone, else the GitHub account's picture, else a letter.
- Pull requests that need attention and workspaces started by another workspace need server fields too. Home leaves
  these options out.
- Actions on a workspace row (rename, status, link, follow, pin, archive) wait for their design.
- Notifications: `apps/control-plane/src/ios-push` stores device tokens, but nothing sends and the app doesn't register.
- App Store: Sign in with Apple, consent for AI, deleting the account in the app, reports and support, and light mode.

## Tests

- `swift test` runs the core's tests. Unit and UI tests run on an iPhone simulator with the scheme Zeros Alpha.
- `UITests/ScreenTourTests.swift` photographs every screen. Add a `shoot` for each new one and compare it with its frame.
- The UI tests run Apple's accessibility audit. On glass, `fg3` text and a written "·" fail its contrast check.
  iOS 27's audit also fails readable words on glass buttons; `UITests/GlassContrast.swift` then measures the picture.
- A slow runner can fail a UI test that passes when it is run again. A test that fails twice is a finding.
