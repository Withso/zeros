import SwiftUI
import ZerosCore

extension SessionModel {
    // MARK: What opens

    /// Every file the workspace changed.
    func showChanges() { present("changes") { SessionChangesSheet(model: self) } }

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

    /// How many files the workspace changed. While it sleeps only the chat can tell: what its last turn changed.
    var changedFiles: Int? {
        if let list = work.changes.list.value { return list.files.count }
        guard !isViewOnly else { return nil }
        return page.map(\.changes.count)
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

    /// The step beside the line. With changes in several repositories the sheet has a button for each.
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
        guard work.pulls.count > 1, let list = work.changes.list.value else { return (changedFiles ?? 0) > 0 }
        return list.files.contains { $0.repository == pull.repository }
    }

    /// Merging and archiving ask first. The others give the agent a task.
    func take(_ step: SessionPullRequestFace.Step, of pull: PullRequestWork) {
        guard allows(step) else { return }
        switch step {
        case .merge: work.question = .merge(repository: pull.repository)
        case .archive: work.question = .archive
        case .create, .fix, .resolve:
            guard !pull.giving, step != .create || pull.stage == nil || pull.newWork else { return }
            pull.giving = true
            Task {
                defer { pull.giving = false }
                guard let task = await task(step, of: pull), allows(step) else { return }
                give(task)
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
        let branch = current?.name ?? own?.branch ?? row.branch
        let folder = own?.checkoutPath.split(separator: "/").last.map(String.init)
        let base = current?.base ?? base(of: pull, row), number = pull.number, failed = pull.checks?.checks.filter { $0.outcome == .failed } ?? []
        async let read = workspaces.prompts(for: name)
        var checkout = current == nil && step != .fix && row.state == .known(.running) ? await work.changes.checkout(pull.repository) : AgentTask.Checkout()
        let prompts = await read
        switch step {
        case .create:
            if let current {
                guard let fresh = await pull.confirmNewWork(), pull.recorded.branch == current else { return nil }
                checkout = fresh
            } else if pull.stage != nil { return nil }
            return .createPullRequest(branch: branch, base: base, repository: name, checkout: checkout, folder: folder,
                                      instructions: prompts.createPullRequest)
        case .resolve: return .resolveConflicts(base: base, checkout: checkout, folder: folder, instructions: prompts.resolveConflicts)
        case .fix:
            guard let number else { return nil }
            return .fixChecks(failed, pull: number, branch: branch, folder: folder, instructions: prompts.fixErrors)
        case .merge, .archive: return nil
        }
    }
}

extension View {
    /// Keeps the workspace's pull requests and its list of changed files up to date while the session is on screen. The
    /// screen carries it, because the line that shows them isn't there before something is known.
    func sessionFollowsWork(_ model: SessionModel) -> some View { modifier(SessionFollowsWork(model: model)) }
}

private struct SessionFollowsWork: ViewModifier {
    let model: SessionModel
    /// How many turns ended since the session opened: each may have pushed, or opened a pull request.
    @State private var turns = 0
    @Environment(\.scenePhase) private var scenePhase

    private struct Follow: Equatable {
        let on: Bool
        let turns: Int
        let recorded: [PullRequestWork.Record]
    }

    private var on: Bool { scenePhase != .background && model.scope.chats.online && model.row != nil }
    /// Only the workspace's computer knows its files. It is never started for them.
    private var readsFiles: Bool { on && model.canWrite && !model.isWorking && model.row?.state == .known(.running) }

    func body(content: Content) -> some View {
        content
            .onChange(of: model.isWorking) { was, now in if was, !now { turns += 1 } }
            .task(id: Follow(on: on, turns: turns, recorded: on ? model.work.pulls.map(\.recorded) : [])) {
                guard on else { return }
                await withTaskGroup(of: Void.self) { group in
                    for pull in model.work.pulls { group.addTask { await pull.follow() } }
                }
            }
            .task(id: readsFiles) {
                guard readsFiles else { return }
                await model.work.changes.load(again: true)
            }
    }
}
