import Foundation
import Observation
import ZerosCore

/// The chat of one open session as it is shown: its page, kept up to date with the store, and the workspace's
/// background tasks.
@MainActor @Observable
final class SessionChat {
    private(set) var page: SessionPage?
    private(set) var tasks: [SessionTask] = []
    /// The run that background tasks belong to, for their output and their stop.
    @ObservationIgnored private(set) var executionID: String?
}
