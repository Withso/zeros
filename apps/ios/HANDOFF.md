# iOS: where the app stands

Checked against the code on 2026-12-27. `README.md` explains how the app is built, tested and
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
- Session: a workspace opens on its chat. The agent's steps stand in groups that open as a sheet, helper agents in cards
  of their own. Cards above the message field ask, tell what went wrong and hold what waits. Stop, Resume and Send now;
  copying, quoting and changing a message; the chats of a workspace, its changed files and its pull request.
- The message field: photos, files up to 500 MB, names of files, chats and pull requests as pills, commands, agent,
  model and effort in one menu, dictation, and dragging a picture into the chat. Everything unsent survives closing
  the app.
- New sessions and new workspaces with their first message, on the screens from before.
- Settings with sign-out of this device or of every session.
- A start without a network opens on the saved copy.

Home, Sign in and Session follow the approved frames, with Apple's own bars, menus, buttons and glass: a frame shows what
stands where, and where Apple's part looks different, Apple's look wins. Don't draw a copy of a part iOS has. The other
screens follow the boards of "Zeros Design V2", page `ios`, until their category is approved again.

## Open faults

- While the live connection is away, a message to a working agent posts at once instead of waiting. The server queues it
  safely, but no "queued" card shows.
- Words typed in the New workspace sheet and not sent are lost when the app ends.
- A link to a workspace followed by Back to Home once hung the app. Not reproduced.

## Waits for something else

- A picture inside a repository, which the Mac shows as its icon, needs a field from the server. The phone shows the
  icon the organization set for everyone, else the GitHub account's picture, else a letter.
- Pull requests that need attention and workspaces started by another workspace need server fields too. Home leaves
  these options out.
- Actions on a workspace row (rename, status, link, follow, pin, archive) wait for their design.
- In a session: the end of a usage limit, plan numbers and Fast need server fields; Tools and Context answer only while
  the agent's session is open.
- Sharing from other apps: the extension is built, and off until its App Group exists (see README).
- Notifications: `apps/control-plane/src/ios-push` stores device tokens, but nothing sends and the app doesn't register.
- App Store: Sign in with Apple, consent for AI, deleting the account in the app, reports and support, and light mode.

## Tests

- `swift test` runs the core's tests. Unit and UI tests run on an iPhone simulator with the scheme Zeros Alpha.
- `UITests/ScreenTourTests.swift` photographs every screen. Add a `shoot` for each new one and compare it with its frame.
- The UI tests run Apple's accessibility audit. On glass, `fg3` text and a written "·" fail its contrast check.
  iOS 27's audit also fails readable words on glass buttons; `UITests/GlassContrast.swift` then measures the picture.
- A slow runner can fail a UI test that passes when it is run again. A test that fails twice is a finding.
