import Foundation
import Observation
import ZerosCore

/// The files a workspace changed, and the lines of each. They come from its computer, so it has to run.
@MainActor @Observable
final class ChangesWork {
    @ObservationIgnored private let workspaceID: String
    /// A request to the open workspace itself: the operation, what it needs, and its answer. It never starts the computer.
    @ObservationIgnored private let ask: @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue
    @ObservationIgnored private let document: () -> CloudWorkspaceDocument?
    @ObservationIgnored private let saved: SavedCopy?
    @ObservationIgnored private let saves: SerialSaves
    @ObservationIgnored private var listed: SavedChangeCounts.Comparison?
    private(set) var list = Resource<WorkspaceChanges>()
    private var last: SavedChangeCounts?

    var comparison: SavedChangeCounts.Comparison? { document().map(SavedChangeCounts.Comparison.init) }

    var counts: SavedChangeCounts? {
        guard let last, last.comparison == comparison else { return nil }
        if document()?.state == .known(.stopped) { return last.comparison.attached ? last : nil }
        return list.value == nil ? nil : last
    }

    /// What each file's page shows, by path.
    private var pages: [String: Resource<FileChange>] = [:]
    /// The pages read since the list was; the others are read again when somebody looks at them.
    @ObservationIgnored private var fresh: Set<String> = []
    /// Counts the lists that came, so that an open page knows of a new one.
    private(set) var round = 0
    @ObservationIgnored private var cameAt: ContinuousClock.Instant?
    /// The last request found the workspace asleep.
    private(set) var asleep = false

    init(workspaceID: String, saved: SavedCopy? = nil, saves: SerialSaves = SerialSaves(), document: @escaping () -> CloudWorkspaceDocument?,
         ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.saved = saved
        self.saves = saves
        self.document = document
        self.ask = ask
    }

    func load(again: Bool = false) async {
        guard let row = document() else { return }
        let key = SavedChangeCounts.Comparison(row)
        if let listed, key != listed {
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
                let (changes, counts) = await SavedChangeCounts.count(files, for: key)
                try Task.checkCancellation()
                guard comparison == key else { throw CancellationError() }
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
        revisions[file.path] == comparison ? pages[file.path] : nil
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
        let comparison: [String: CloudJSONValue]
    }

    func submission(after head: String?, in repository: String?, base: String) async -> Submission? {
        guard document()?.state == .known(.running) else { return nil }
        var common: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
        if let repository { common["repository"] = .string(repository) }
        guard let counts = try? await ask("git.changeCounts", common),
              let uncommitted = counts.objectValue?["uncommitted"]?.integer else { return nil }
        var diff = common
        diff["base"] = .string(base)
        diff["summaryLimit"] = 0
        if uncommitted == 0 {
            guard let head, !head.isEmpty, document()?.state == .known(.running) else { return nil }
            let log = try? await ask("git.log", common.merging(["limit": 100]) { $1 })
            guard case .array(let commits) = log?.objectValue?["commits"],
                  case .string(let tip) = commits.first?.objectValue?["sha"],
                  commits.contains(where: { $0.objectValue?["parents"]?.arrayValue?.contains(.string(head)) == true }),
                  document()?.state == .known(.running) else { return nil }
            // An explicit ref excludes commits already on the target, even when Changes falls back to
            // the branch's creation point. Compare the remaining commits from their merge base.
            let target: CloudJSONValue = .string("origin/" + base)
            let ahead = try? await ask("git.log", common.merging(["base": target, "ref": .string(tip), "limit": 1]) { $1 })
            guard ahead?.objectValue?["commits"]?.arrayValue?.isEmpty == false else { return nil }
            diff["mode"] = "refs"
            diff["base"] = target
            diff["head"] = .string(tip)
        } else {
            diff["mode"] = "worktree-vs-head"
            diff["base"] = nil
        }
        guard document()?.state == .known(.running), let status = try? await ask("git.status", common) else { return nil }
        let checkout = AgentTask.Checkout(status: status, counts: counts)
        guard document()?.state == .known(.running), var answer = try? await ask("git.diff", diff) else { return nil }
        if uncommitted == 0 {
            guard answer.objectValue?["files"]?.arrayValue?.isEmpty == false, let head,
                  document()?.state == .known(.running) else { return nil }
            diff["mode"] = "range"
            diff["base"] = .string(head)
            guard let range = try? await ask("git.diff", diff) else { return nil }
            answer = range
        }
        let folder = repository.flatMap { name in
            document()?.repositories?.first { $0.repository == name }?.checkoutPath.split(separator: "/").last.map(String.init)
        }
        guard let files = try? WorkspaceChangeAnswers.files(diff: answer, status: status, repository: repository, prefix: folder),
              !files.isEmpty else { return nil }
        return Submission(checkout: checkout, changes: WorkspaceChanges(files), comparison: diff)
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
