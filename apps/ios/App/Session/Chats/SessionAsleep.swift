import SwiftUI
import ZerosCore

/// In place of what only the workspace's computer can tell, while it sleeps: one line, and the button that starts it.
/// Nothing starts by itself.
struct SessionAsleep: View {
    let model: SessionModel
    /// Reads again once the computer runs.
    let awake: @MainActor () async -> Void

    var body: some View {
        Group {
            if model.canWrite {
                QuietScreen(line: "\(line)", button: model.wakeTitle, busy: model.work.starting || model.row?.state == .known(.starting)) {
                    Task { if await model.wake() { await awake() } }
                }
            } else {
                QuietScreen(line: "The workspace is asleep")
            }
        }
        .accessibilityIdentifier("session-asleep")
    }

    private var line: String { model.startFailure ?? String(localized: "The workspace is asleep") }
}

extension SessionModel {
    /// Starts the workspace's computer and says when it runs. `alerts` where nothing else on the screen tells of a failure.
    func wake(alerts: Bool = true) async -> Bool {
        do {
            if try await workspaces.start(workspace) { return true }
        } catch is CancellationError {
            return false
        } catch {}
        if alerts { work.problem = startFailure ?? String(localized: "The workspace didn’t start. Try again.") }
        return false
    }
}
