import SwiftUI
import ZerosCore

extension SessionModel {
    // MARK: What opens

    /// Every file the workspace changed.
    func showChanges() { present("changes") { SessionPullRequestSheet(model: self, files: true) } }

    /// The lines of one file. `path`: as a tool of the agent names it, in the repository or on the whole computer.
    func showChanges(file path: String) { present("changes-file") { SessionFileSheet(model: self, path: path) } }

    /// The pull request with its checks, or that there is none.
    func showPullRequest() { present("pull-request") { SessionPullRequestSheet(model: self) } }

    // MARK: What the line above the message field says

    var pullRequestFace: SessionPullRequestFace? {
        guard let row else { return nil }
        let pull = work.pull
        if let pull, let stage = pull.stage {
            return .of(stage, number: pull.number, base: base(of: pull, row), checks: pull.checks,
                       mergeableState: pull.pull?.mergeableState, newWork: pull.newWork && allows(.create)).offering(allows)
        }
        guard let count = changedFiles, count > 0 else { return nil }
        return .changes(count).offering(allows)
    }

    /// The full workspace comparison. A turn's edits belong only to that turn.
    var changedFiles: Int? { isViewOnly ? nil : work.changes.counts?.total }

    func statusTotals(for pull: PullRequestWork) -> SessionChangeTotals {
        guard let row else { return .unknown }
        return work.statusTotals(for: pull, in: row, isViewOnly: isViewOnly)
    }

    func allows(_ step: SessionPullRequestFace.Step) -> Bool {
        guard let row, row.archivedAt == nil, scope.chats.online else { return false }
        // The agent's own work comes first: a task would only wait behind it, and a merge could take half of it.
        return step == .archive ? row.access(for: workspace.account.accountID).allowsManagement : canWrite && !isWorking
    }

    func base(of pull: PullRequestWork, _ row: CloudWorkspaceDocument) -> String {
        pull.pull?.baseBranch ?? repository(of: pull, row)?.baseBranch ?? row.baseBranch
    }

    private func repository(of pull: PullRequestWork, _ row: CloudWorkspaceDocument) -> CloudWorkspaceRepository? {
        guard let name = pull.repository else { return nil }
        return row.repositories?.first { $0.repository == name }
    }

    // MARK: The next step

    func takeNextStep() {
        guard let step = pullRequestFace?.step else { return }
        if step == .create {
            if let pull = pullToCreate { take(.create, of: pull) } else { showPullRequest() }
        } else if let pull = work.pull {
            take(step, of: pull)
        }
    }

    private var pullToCreate: PullRequestWork? {
        guard work.pulls.count > 1 else { return work.pulls.first }
        let changed = work.pulls.filter { $0.stage == nil ? hasChanges($0) : $0.newWork }
        return changed.count == 1 ? changed[0] : nil
    }

    /// Whether files of this pull request's repository changed, as far as is known.
    func hasChanges(_ pull: PullRequestWork) -> Bool {
        guard let repository = pull.repository else { return (changedFiles ?? 0) > 0 }
        return !isViewOnly && (work.changes.counts?.files[repository] ?? 0) > 0
    }

    /// Merging and archiving ask first. The others give the agent a task.
    func take(_ step: SessionPullRequestFace.Step, of pull: PullRequestWork) {
        guard allows(step), work.pulls.contains(where: { $0 === pull }) else { return }
        switch step {
        case .merge: work.question = .merge(repository: pull.repository, revision: pull.reviewRevision)
        case .archive: work.question = .archive
        case .create, .fix, .resolve:
            guard !pull.giving, step != .create || pull.stage == nil || pull.newWork else { return }
            let chat = key, revision = pull.reviewRevision, checks = pull.checks
            pull.giving = true
            Task {
                defer { pull.giving = false }
                guard let task = await task(step, of: pull), key == chat, allows(step), revision == pull.reviewRevision,
                      work.pulls.contains(where: { $0 === pull }), !pull.missed else { return }
                if step == .fix { guard case .failed = pull.stage, checks == pull.checks else { return } }
                if step == .resolve, pull.stage != .conflicts { return }
                guard await hand(over: task) else { return }
                // The button takes no second tap until the agent has begun, or didn't after a while.
                var rounds = 0
                while !isWorking, work.problem == nil, rounds < 40 {
                    rounds += 1
                    try? await Task.sleep(for: .milliseconds(200))
                }
            }
        }
    }

    private func task(_ step: SessionPullRequestFace.Step, of pull: PullRequestWork) async -> AgentTask? {
        guard let row else { return nil }
        let own = repository(of: pull, row), name = pull.repository ?? row.repository
        let current = step == .create && pull.newWork ? pull.recorded.branch : nil
        let counted = step == .create && current == nil ? work.changes.counts?.comparison.checkout(of: pull.repository) : nil
        guard pull.repository == nil || own != nil else { return nil }
        let folder = own?.checkoutPath.split(separator: "/").last.map(String.init)
        let number = pull.number, failed = pull.checks?.checks.filter { $0.outcome == .failed } ?? []
        async let read = workspaces.prompts(for: name)
        var checkout = current == nil && step != .fix && row.state == .known(.running) ? await work.changes.checkout(pull.repository) : AgentTask.Checkout()
        let prompts = await read
        switch step {
        case .create:
            let branch: String, base: String
            if let current {
                guard let fresh = await pull.confirmNewWork(), pull.recorded.branch == current else { return nil }
                checkout = fresh
                (branch, base) = (current.name, current.base)
            } else {
                guard pull.stage == nil, let counted, let head = counted.branch,
                      counted == work.changes.counts?.comparison.checkout(of: pull.repository) else { return nil }
                (branch, base) = (head, counted.baseBranch)
            }
            return .createPullRequest(branch: branch, base: base, repository: name, checkout: checkout, folder: folder,
                                      instructions: prompts.createPullRequest)
        case .resolve: return .resolveConflicts(base: base(of: pull, row), checkout: checkout, folder: folder, instructions: prompts.resolveConflicts)
        case .fix:
            guard let number else { return nil }
            return .fixChecks(failed, pull: number, branch: own?.branch ?? row.branch, folder: folder, instructions: prompts.fixErrors)
        case .merge, .archive: return nil
        }
    }
}

extension WorkspaceWork {
    func statusTotals(for pull: PullRequestWork, in row: CloudWorkspaceDocument, isViewOnly: Bool) -> SessionChangeTotals {
        guard pulls.contains(where: { $0 === pull }),
              (pull.repository != nil) == ((row.repositories?.count ?? 0) > 1),
              let checkout = SavedChangeCounts.Comparison(row).checkout(of: pull.repository) else { return .unknown }
        if let authority = pull.authority?.fields {
            guard authority["repositoryId"] == nil || checkout.id == nil || authority["repositoryId"] == checkout.id.map(CloudJSONValue.string),
                  authority["repository"] == nil || authority["repository"] == .string(checkout.repository),
                  authority["branch"] == nil || authority["branch"] == checkout.branch.map(CloudJSONValue.string),
                  authority["baseBranch"] == nil || authority["baseBranch"] == .string(checkout.baseBranch) else { return .unknown }
        }
        if let submission = pull.submission { return submission.totals }
        if isViewOnly && pull.stage == .merged { return .unknown }

        let remote: SessionChangeTotals
        if !pull.missed, let request = pull.pull, pull.authority != nil {
            remote = SessionChangeTotals(files: request.changedFiles, added: request.additions, removed: request.deletions)
        } else { remote = .unknown }

        if let local = changes.totals(for: pull.repository) {
            return local.preferringCheckout(over: remote)
        }
        guard remote == .unknown, row.state == .known(.stopped) || pull.stage == nil, !isViewOnly, let saved = changes.counts else { return remote }
        let count = pull.repository.map { saved.files[$0, default: 0] } ?? saved.total
        return SessionChangeTotals(files: count, added: nil, removed: nil)
    }
}

extension View {
    /// Keeps the workspace's pull requests and its list of changed files up to date while the session is on screen. The
    /// screen carries it, because the line that shows them isn't there before something is known.
    func sessionFollowsWork(_ model: SessionModel) -> some View { modifier(SessionFollowsWork(model: model)) }
}

private struct SessionFollowsWork: ViewModifier {
    let model: SessionModel
    @State private var lastTurn: ContinuousClock.Instant?
    // Keep the file task paused until onChange records the end of the turn.
    @State private var working = false
    @Environment(\.scenePhase) private var scenePhase

    private struct Follow: Equatable {
        let on: Bool
        let lastTurn: ContinuousClock.Instant?
        let recorded: [PullRequestWork.Record]
    }

    private var on: Bool { scenePhase != .background && model.scope.chats.online && model.row != nil }
    private struct Files: Equatable {
        let comparison: SavedChangeCounts.Comparison
        let asleep: Bool
    }

    private var files: Files? {
        guard let comparison = model.work.changes.comparison, !model.isViewOnly, scenePhase != .background else { return nil }
        if model.isAsleep { return Files(comparison: comparison, asleep: true) }
        guard on, model.canWrite, !working, !model.isWorking, model.row?.state == .known(.running) else { return nil }
        return Files(comparison: comparison, asleep: false)
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: model.isWorking, initial: true) { was, now in
                working = now
                if was, !now { lastTurn = .now }
            }
            .task(id: Follow(on: on, lastTurn: lastTurn, recorded: on ? model.work.pulls.map(\.recorded) : [])) {
                guard on else { return }
                await withTaskGroup(of: Void.self) { group in
                    for pull in model.work.pulls { group.addTask { [lastTurn] in await pull.follow(after: lastTurn) } }
                }
            }
            .task(id: files) {
                guard files != nil else { return }
                await model.work.changes.load(again: true, after: lastTurn)
            }
    }
}
