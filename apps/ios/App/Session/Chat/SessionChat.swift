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
    /// Who wrote a message that isn't yours, by the message's id.
    var senders: [String: String] = [:]

    /// Keeps the page up to date for as long as the chat is on the screen.
    func follow(_ model: SessionModel) async {}
}
