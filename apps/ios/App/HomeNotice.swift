import Foundation
import Observation
import ZerosCore

/// What Home's small pill says, as on the board: one thing at a time, the first that is true in this order.
nonisolated enum HomeNotice: Equatable {
    /// No network: the list is from the last time.
    case offline
    /// The network is there and the live connection isn't: the rows keep the state they had.
    case reconnecting
    /// The server didn't answer: the list is from the last time.
    case notUpToDate
    /// You read here and can't start a workspace.
    case viewOnly

    /// Only `viewOnly` until there is a list to show; a read that failed with nothing to show has its own screen.
    /// `missed`: the list asked for in this one's place didn't come.
    @MainActor static func of(_ page: Resource<WorkspacePage>?, missed: Bool = false, online: Bool,
                              reconnecting: Bool = false, viewOnly: Bool = false) -> HomeNotice? {
        if page?.value != nil {
            if !online { return .offline }
            if reconnecting { return .reconnecting }
            if missed || page?.missed == true { return .notUpToDate }
        }
        return viewOnly ? .viewOnly : nil
    }

    var words: String {
        switch self {
        case .offline: String(localized: "Offline")
        case .reconnecting: String(localized: "Reconnecting…")
        case .notUpToDate: String(localized: "Not up to date")
        case .viewOnly: String(localized: "View only")
        }
    }
}

/// How Home hears of changes: the phone's network path, and the account stream over it. Observed, so its notice follows
/// both even while no chat is open.
@MainActor @Observable
final class HomeConnection {
    /// Whether the phone has a usable network path.
    private(set) var online = true
    /// The stream has been away for a while with the network there. Most of the time it is back sooner than anyone needs
    /// to know.
    private(set) var reconnecting = false
    @ObservationIgnored private var away = false
    @ObservationIgnored private var waiting: Task<Void, Never>?
    @ObservationIgnored private let patience: Duration

    init(patience: Duration = .seconds(5)) { self.patience = patience }

    func network(online: Bool) {
        guard online != self.online else { return }
        self.online = online
        watch()
    }

    /// `away`: the app is trying to open the stream, or to get it back.
    func stream(away: Bool) {
        guard away != self.away else { return }
        self.away = away
        watch()
    }

    private func watch() {
        waiting?.cancel()
        if reconnecting { reconnecting = false }
        guard online, away else { return }
        waiting = Task { [patience] in
            do { try await Task.sleep(for: patience) } catch { return }
            guard !Task.isCancelled else { return }
            reconnecting = true
        }
    }
}
