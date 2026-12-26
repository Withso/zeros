import Foundation
import Observation
import ZerosCore

/// The chat of one open session as it is shown: its page, kept up to date with the store, and the workspace's
/// background tasks.
@MainActor @Observable
final class SessionChat {
    private(set) var page: SessionPage?
    /// What the workspace says goes on in the background. `followTasks` keeps it.
    var tasks: [SessionTask] = []
    /// The run that background tasks belong to, for their output and their stop.
    @ObservationIgnored var executionID: String?
    /// The agent has answered and stays only for its background tasks, as the workspace says with their list.
    var waitsForTasks = false
    /// What else is known of the background work, and how you left its card.
    var background = SessionBackground()
}
