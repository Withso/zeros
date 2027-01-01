import Foundation
import Observation
import SwiftUI
import ZerosCore

/// What the parts of a session know of its workspace beside the chat: its pull requests, changed files and setup, and
/// what is being asked or was just done to its chats. One for all chats of the workspace, so that going from one chat to
/// another keeps it.
@MainActor @Observable
final class WorkspaceWork {
    let workspace: ChatCacheKey.Workspace
    /// One per repository, in the workspace's own order.
    private(set) var pulls: [PullRequestWork]
    let changes: ChangesWork
    let reviews = ReviewWork()
    let tools = WorkspaceTools()
    let setup: SetupWork

    /// A chat that was just closed, for "Undo".
    var closed: WorkspaceChat?
    @ObservationIgnored private var forgetting: Task<Void, Never>?
    /// What Apple's alert asks now.
    var question: WorkspaceQuestion?
    /// Why something couldn't be done, in one sentence.
    var problem: String?
    /// It was archived from its own screen, which then goes.
    var archived = false
    /// The computer is being started from here.
    var starting = false
    /// The workspace as it was, by `updatedAt`, when a start from here failed. Whatever is newer than this is right.
    var failedStart: String?
    /// The `wakesOnUseUntil` whose time is over.
    var useEnded: CloudWakesOnUse?

    init(workspace: ChatCacheKey.Workspace, transport: any ShellTransport, now: @escaping () -> Date, saved: SavedCopy?, saves: SerialSaves,
         document: @escaping () -> CloudWorkspaceDocument?, mayReadGit: @escaping () -> Bool,
         ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspace = workspace
        let all = document()?.repositories ?? []
        let names: [String?] = all.count > 1 ? all.map(\.repository) : [nil]
        pulls = names.map { name in
            PullRequestWork(workspace: workspace, repository: name, transport: transport, now: now) {
                guard let row = document() else { return nil }
                guard let name else { return row.github }
                return row.repositories?.first { $0.repository == name }?.github
            }
        }
        changes = ChangesWork(workspaceID: workspace.workspaceID, saved: saved, saves: saves,
                              document: { mayReadGit() ? document() : nil }, ask: ask)
        setup = SetupWork(workspaceID: workspace.workspaceID, saved: saved, document: document, ask: ask)
        for pull in pulls { pull.changes = changes }
    }

    /// The one whose next step counts most, for the line above the message field.
    var pull: PullRequestWork? { orderedPulls.first }

    /// Stable sorting keeps the workspace's own order for repositories with the same priority.
    var orderedPulls: [PullRequestWork] {
        func weight(_ pull: PullRequestWork) -> Int { Self.priority(pull.stage, newWork: pull.newWork) }
        return pulls.sorted { weight($0) > weight($1) }
    }

    static func priority(_ stage: PullRequestStage?, newWork: Bool) -> Int {
        switch stage {
        case .conflicts: 7
        case .failed, .notMergeable: 6
        case .closed: 5
        case .ready: 4
        case .merged: newWork ? 2 : 1
        case nil: 0
        default: 3
        }
    }

    /// Shows for a while that a chat was closed.
    func say(closed chat: WorkspaceChat) {
        forgetting?.cancel()
        closed = chat
        AccessibilityNotification.Announcement(SessionNotices.closed(chat) {}.spoken).post()
        forgetting = Task { [weak self] in
            do { try await Task.sleep(for: SessionNotice.duration(.seconds(6))) } catch { return }
            if self?.closed == chat { self?.closed = nil }
        }
    }
}

/// The questions that need a yes before something is done.
nonisolated enum WorkspaceQuestion: Equatable, Identifiable, Sendable {
    case rename(WorkspaceChat)
    /// The agent works in it, and closing stops it.
    case close(WorkspaceChat)
    /// The pull request's repository, in a workspace with several.
    case merge(repository: String?, revision: ReviewRevision? = nil)
    case archive

    var id: String {
        switch self {
        case .rename(let chat): "rename-\(chat.id)"
        case .close(let chat): "close-\(chat.id)"
        case .merge: "merge"
        case .archive: "archive"
        }
    }
}
