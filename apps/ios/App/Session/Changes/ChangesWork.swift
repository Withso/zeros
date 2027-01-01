import Foundation
import Observation
import ZerosCore

/// The files a workspace changed, and the lines of each. They come from its computer, so it has to run.
@MainActor @Observable
final class ChangesWork {
    @ObservationIgnored private let workspaceID: String
    /// A request to the open workspace itself: the operation, what it needs, and its answer. It never starts the computer.
    @ObservationIgnored private let request: @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue
    @ObservationIgnored private let document: () -> CloudWorkspaceDocument?
    @ObservationIgnored private let saved: SavedCopy?
    @ObservationIgnored private let saves: SerialSaves
    @ObservationIgnored private var listed: SavedChangeCounts.Comparison?
    private(set) var list = Resource<WorkspaceChanges>()
    private var last: SavedChangeCounts?
    private var counted: [String?: SessionChangeTotals] = [:]
    var pillLines: SessionPillLines { totals(for: nil)?.lines ?? .none }

    func totals(for repository: String?) -> SessionChangeTotals? {
        guard current != nil, !asleep, !list.missed, listed?.checkout(of: repository) != nil else { return nil }
        return counted[repository] ?? .empty
    }

    var comparison: SavedChangeCounts.Comparison? { document().map(SavedChangeCounts.Comparison.init) }

    var current: WorkspaceChanges? {
        guard let listed, listed == comparison, document()?.state == .known(.running) else { return nil }
        return list.value
    }

    /// The summary, list and file navigation always use the same checkout and comparison.
    func files(for pull: PullRequestWork?) -> WorkspaceChanges? {
        guard document()?.state == .known(.running) else { return nil }
        if let repository = pull?.repository, comparison?.checkout(of: repository) == nil { return nil }
        return pull?.submission?.changes ?? current?.only(pull?.repository)
    }

    var counts: SavedChangeCounts? {
        guard let last, last.comparison == comparison else { return nil }
        if document()?.state == .known(.stopped) { return last.comparison.attached ? last : nil }
        return current == nil ? nil : last
    }

    /// What each file's page shows, by path.
    private var pages: [String: Resource<FileChange>] = [:]
    /// The pages read since the list was; the others are read again when somebody looks at them.
    @ObservationIgnored private var fresh: Set<String> = []
    /// Counts the lists that came, so that an open page knows of a new one.
    private(set) var round = 0
    @ObservationIgnored private var startedAt: ContinuousClock.Instant?
    @ObservationIgnored private var cameAt: ContinuousClock.Instant?
    /// The last request found the workspace asleep.
    private(set) var asleep = false

    init(workspaceID: String, saved: SavedCopy? = nil, saves: SerialSaves = SerialSaves(), document: @escaping () -> CloudWorkspaceDocument?,
         ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.saved = saved
        self.saves = saves
        self.document = document
        request = ask
    }

    /// Recheck the live seat, workspace access and checkout on both sides of every suspension.
    private func ask(_ op: String, _ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
        guard let key = comparison, document()?.state == .known(.running), !Task.isCancelled else { throw CancellationError() }
        let result = try await request(op, params)
        guard key == comparison, document()?.state == .known(.running), !Task.isCancelled else { throw CancellationError() }
        return result
    }

    func load(again: Bool = false, after: ContinuousClock.Instant? = nil) async {
        guard let row = document() else { return }
        let key = SavedChangeCounts.Comparison(row)
        if let listed, key != listed {
            counted = [:]
            list.invalidate()
            list = Resource()
            pages.removeAll()
            revisions.removeAll()
            fresh.removeAll()
            cameAt = nil
        }
        listed = key
        if row.state == .known(.stopped) {
            asleep = true
            guard key.attached, counts == nil, let copy = await saved?.changeCounts(workspaceID), copy.comparison == key,
                  comparison == key, document()?.state == .known(.stopped), counts == nil else { return }
            last = copy
            return
        }
        guard again || list.value == nil else { return }
        // A comparison already in flight when a turn ended may not include its edits.
        if let after, let startedAt, startedAt < after, list.loading {
            await list.waitForLoad()
            guard !Task.isCancelled, listed == key, comparison == key, document()?.state == .known(.running) else { return }
        }
        if !list.loading { startedAt = .now }
        await list.load { [self] in
            try await noticingSleep {
                var files: [ChangedFile] = []
                let all = row.repositories ?? []
                let checkouts: [CloudWorkspaceRepository?] = all.count > 1 ? all : [nil]
                for checkout in checkouts {
                    guard document()?.state == .known(.running) else { throw CancellationError() }
                    let repository = checkout?.repository
                    let folder = checkout?.checkoutPath.split(separator: "/").last.map(String.init)
                    guard let base = key.base(of: repository) else { throw CancellationError() }
                    var common: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
                    if let repository { common["repository"] = .string(repository) }
                    let diff = try await ask("git.diff", common.merging(
                        ["mode": .string("worktree-vs-base"), "base": .string(base), "summaryLimit": .integer(0)]) { $1 })
                    // Files git doesn't know yet are only in its status.
                    guard document()?.state == .known(.running) else { throw CancellationError() }
                    let status = try await ask("git.status", common)
                    files += try WorkspaceChangeAnswers.files(diff: diff, status: status, repository: repository, prefix: folder)
                }
                let (changes, counts, totals) = await SavedChangeCounts.count(files, for: key)
                try Task.checkCancellation()
                guard comparison == key else { throw CancellationError() }
                counted = totals
                last = counts
                fresh = []
                round += 1
                cameAt = .now
                if let saved, key.attached {
                    let at = Date()
                    saves.enqueue { [workspaceID] in await saved.save(counts, of: workspaceID, at: at) }
                }
                return changes
            }
        }
    }

    /// For a screen that comes up: reads the list again unless it just came.
    func refresh() async {
        if listed == comparison, let cameAt, cameAt.duration(to: .now) < .seconds(10) { return }
        await load(again: true)
    }

    private var revisions: [String: [String: CloudJSONValue]] = [:]

    func page(_ file: ChangedFile, comparison: [String: CloudJSONValue]? = nil) -> Resource<FileChange>? {
        guard document()?.state == .known(.running), listed == nil || listed == self.comparison else { return nil }
        return revisions[file.path] == comparison ? pages[file.path] : nil
    }

    func load(_ file: ChangedFile, again: Bool = false, comparison paramsForRevision: [String: CloudJSONValue]? = nil) async {
        guard document()?.state == .known(.running) else { return }
        if revisions[file.path] != paramsForRevision {
            pages.removeValue(forKey: file.path)?.invalidate()
            revisions[file.path] = paramsForRevision
        }
        let page = pages[file.path] ?? Resource()
        if pages[file.path] == nil { pages[file.path] = page }
        guard again || page.value == nil || !fresh.contains(file.path) else { return }
        await page.load { [self] in
            fresh.insert(file.path)
            return try await noticingSleep {
                var params: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
                if let repository = file.repository { params["repository"] = .string(repository) }
                if file.untracked {
                    params["path"] = .string(file.repositoryPath)
                    return try FileChange(file: await ask("file.read", params))
                }
                guard let base = comparison?.base(of: file.repository) else { throw CancellationError() }
                params.merge(["mode": .string("worktree-vs-base"), "base": .string(base), "filePath": .string(file.repositoryPath),
                              "summaryLimit": .integer(1)]) { $1 }
                if let paramsForRevision {
                    params = paramsForRevision
                    params["filePath"] = .string(file.repositoryPath)
                    params["summaryLimit"] = 1
                }
                if let old = file.oldPath { params["oldFilePath"] = .string(old) }
                let change = try FileChange(diff: await ask("git.diff", params), binary: file.binary)
                // Git has no lines for a picture; the file itself is one.
                guard document()?.state == .known(.running), change == .binary, file.kind != .deleted, Self.isPicture(file.path) else { return change }
                var read: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID), "path": .string(file.repositoryPath)]
                if let repository = file.repository { read["repository"] = .string(repository) }
                return try FileChange(file: await ask("file.read", read))
            }
        }
    }

    struct Branch: Equatable {
        let repository: String
        let name: String
        let base: String
        let head: String?
    }

    func runningBranch(_ repository: String?, for user: String) -> Branch? {
        guard let row = document(), row.state == .known(.running), row.archivedAt == nil,
              row.access(for: user).allowsExecution else { return nil }
        if let repository {
            guard let own = row.repositories?.first(where: { $0.repository == repository }) else { return nil }
            return Branch(repository: repository, name: own.github?.branch ?? own.branch,
                          base: own.github?.baseBranch ?? own.baseBranch, head: own.github?.headSha)
        }
        return Branch(repository: row.repository, name: row.github?.branch ?? row.branch,
                      base: row.github?.baseBranch ?? row.baseBranch, head: row.github?.headSha)
    }

    /// A squash can leave the old diff behind. Conversely, updating from the target can add descendants
    /// of the merged head with no new files to submit. Require both kinds of evidence in this checkout.
    struct Submission {
        let checkout: AgentTask.Checkout
        let changes: WorkspaceChanges
        let totals: SessionChangeTotals
        let comparison: [String: CloudJSONValue]
    }

    func submission(after head: String?, in repository: String?, base: String) async -> Submission? {
        guard document()?.state == .known(.running) else { return nil }
        var common: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
        if let repository { common["repository"] = .string(repository) }
        guard let counts = try? await ask("git.changeCounts", common),
              let uncommitted = counts.objectValue?["uncommitted"]?.integer else { return nil }
        guard let head, !head.isEmpty,
              let log = try? await ask("git.log", common.merging(["limit": 1000]) { $1 }),
              case .array(let commits) = log.objectValue?["commits"],
              case .string(let tip) = commits.first?.objectValue?["sha"] else { return nil }
        var diff = common
        diff["summaryLimit"] = 0
        diff["mode"] = "worktree-vs-head"
        if tip != head {
            guard commits.contains(where: { $0.objectValue?["parents"]?.arrayValue?.contains(.string(head)) == true }) else { return nil }
            let target: CloudJSONValue = .string("origin/" + base)
            let ahead = try? await ask("git.log", common.merging(["base": target, "ref": .string(tip), "limit": 1000]) { $1 })
            guard case .array(let outgoing) = ahead?.objectValue?["commits"], outgoing.count < 1000 else { return nil }
            if !outgoing.isEmpty {
                let refs = diff.merging(["mode": "refs", "base": target, "head": .string(tip)]) { _, value in value }
                guard let published = try? await ask("git.diff", refs) else { return nil }
                if published.objectValue?["files"]?.arrayValue?.isEmpty == false {
                    guard let floor = await submissionBase(head: head, tip: tip, target: target, outgoing: outgoing, common: common) else { return nil }
                    diff["mode"] = "worktree-vs-base"
                    diff["base"] = floor
                }
            }
        }
        guard diff["mode"] != "worktree-vs-head" || uncommitted > 0,
              let status = try? await ask("git.status", common),
              let answer = try? await ask("git.diff", diff),
              let latest = try? await ask("git.log", common.merging(["limit": 1]) { $1 }),
              latest.objectValue?["commits"]?.arrayValue?.first?.objectValue?["sha"] == .string(tip) else { return nil }
        let checkout = AgentTask.Checkout(status: status, counts: counts)
        let folder = repository.flatMap { name in
            document()?.repositories?.first { $0.repository == name }?.checkoutPath.split(separator: "/").last.map(String.init)
        }
        guard let files = try? WorkspaceChangeAnswers.files(diff: answer, status: status, repository: repository, prefix: folder),
              !files.isEmpty else { return nil }
        let changes = WorkspaceChanges(files)
        return Submission(checkout: checkout, changes: changes, totals: SessionChangeTotals(changes), comparison: diff)
    }

    private func submissionBase(head: String, tip: String, target: CloudJSONValue, outgoing: [CloudJSONValue],
                                common: [String: CloudJSONValue]) async -> CloudJSONValue? {
        let pending = Set(outgoing.compactMap { $0.objectValue?["sha"]?.text })
        guard pending.count == outgoing.count else { return nil }
        guard pending.contains(head) else { return target }
        // A squash leaves the old head outside the target. Only a merge can bring in newer target
        // history. A commit in head..tip but outside target..tip proves that the checkout did so.
        guard outgoing.contains(where: { ($0.objectValue?["parents"]?.arrayValue?.count ?? 0) > 1 }) else { return .string(head) }
        let range = common.merging(["base": .string(head), "ref": .string(tip), "limit": 1000]) { $1 }
        guard let history = try? await ask("git.log", range),
              case .array(let recent) = history.objectValue?["commits"], !recent.isEmpty else { return nil }
        for commit in recent {
            guard let sha = commit.objectValue?["sha"]?.text else { return nil }
            if !pending.contains(sha) { return target }
        }
        return .string(head)
    }

    /// What git says of the open checkout now, for the agent's task. While the workspace sleeps nothing is known.
    func checkout(_ repository: String?) async -> AgentTask.Checkout {
        var params: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
        if let repository { params["repository"] = .string(repository) }
        guard document()?.state == .known(.running), let status = try? await ask("git.status", params),
              document()?.state == .known(.running) else { return AgentTask.Checkout() }
        return AgentTask.Checkout(status: status, counts: try? await ask("git.changeCounts", params))
    }

    nonisolated static func isPicture(_ path: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "ico"].contains((path as NSString).pathExtension.lowercased())
    }

    private func noticingSleep<Answer>(_ read: () async throws -> Answer) async throws -> Answer {
        do {
            let answer = try await read()
            asleep = false
            return answer
        } catch {
            asleep = error as? WorkspaceRequestFailure == .asleep
            throw error
        }
    }
}
