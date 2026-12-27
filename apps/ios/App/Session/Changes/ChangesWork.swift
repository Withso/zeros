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
    @ObservationIgnored private var listed: SavedChangeCounts.Comparison?
    private(set) var list = Resource<WorkspaceChanges>()
    private var last: SavedChangeCounts?

    var comparison: SavedChangeCounts.Comparison? { document().map(SavedChangeCounts.Comparison.init) }

    var counts: SavedChangeCounts? {
        guard let last, last.comparison == comparison, list.value != nil || document()?.state == .known(.stopped) else { return nil }
        return last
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

    init(workspaceID: String, saved: SavedCopy? = nil, document: @escaping () -> CloudWorkspaceDocument?,
         ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.saved = saved
        self.document = document
        self.ask = ask
    }

    private struct Checkout {
        let base: String
        /// The repository and its folder, only in a workspace with several.
        let repository: String?
        let folder: String?
    }

    private var checkouts: [Checkout] {
        guard let row = document() else { return [] }
        guard let all = row.repositories, all.count > 1 else { return [Checkout(base: row.baseBranch, repository: nil, folder: nil)] }
        return all.map { Checkout(base: $0.baseBranch, repository: $0.repository, folder: $0.checkoutPath.split(separator: "/").last.map(String.init)) }
    }

    func load(again: Bool = false) async {
        guard let row = document() else { return }
        let key = SavedChangeCounts.Comparison(row)
        if let listed, key != listed {
            list.invalidate()
            list = Resource()
            pages.removeAll()
            fresh.removeAll()
            cameAt = nil
        }
        listed = key
        if row.state == .known(.stopped) {
            asleep = true
            guard counts == nil, let copy = await saved?.changeCounts(workspaceID), copy.comparison == key,
                  comparison == key, document()?.state == .known(.stopped), counts == nil else { return }
            last = copy
            return
        }
        guard again || list.value == nil else { return }
        await list.load { [self] in
            try await noticingSleep {
                var files: [ChangedFile] = []
                for checkout in checkouts {
                    var common: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
                    if let repository = checkout.repository { common["repository"] = .string(repository) }
                    let diff = try await ask("git.diff", common.merging(
                        ["mode": .string("worktree-vs-base"), "base": .string(checkout.base), "summaryLimit": .integer(0)]) { $1 })
                    // Files git doesn't know yet are only in its status.
                    let status = try await ask("git.status", common)
                    files += try WorkspaceChangeAnswers.files(diff: diff, status: status, repository: checkout.repository, prefix: checkout.folder)
                }
                try Task.checkCancellation()
                guard comparison == key else { throw CancellationError() }
                let changes = WorkspaceChanges(files)
                let counts = SavedChangeCounts(changes, for: key)
                last = counts
                fresh = []
                round += 1
                cameAt = .now
                await saved?.save(counts, of: workspaceID, at: Date())
                return changes
            }
        }
    }

    /// For a screen that comes up: reads the list again unless it just came.
    func refresh() async {
        if listed == comparison, let cameAt, cameAt.duration(to: .now) < .seconds(10) { return }
        await load(again: true)
    }

    func page(_ file: ChangedFile) -> Resource<FileChange>? { pages[file.path] }

    func load(_ file: ChangedFile, again: Bool = false) async {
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
                let base = checkouts.first { $0.repository == file.repository }?.base ?? document()?.baseBranch ?? "main"
                params.merge(["mode": .string("worktree-vs-base"), "base": .string(base), "filePath": .string(file.repositoryPath),
                              "summaryLimit": .integer(1)]) { $1 }
                if let old = file.oldPath { params["oldFilePath"] = .string(old) }
                let change = try FileChange(diff: await ask("git.diff", params), binary: file.binary)
                // Git has no lines for a picture; the file itself is one.
                guard change == .binary, file.kind != .deleted, Self.isPicture(file.path) else { return change }
                var read: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID), "path": .string(file.repositoryPath)]
                if let repository = file.repository { read["repository"] = .string(repository) }
                return try FileChange(file: await ask("file.read", read))
            }
        }
    }

    /// What git says of the open checkout now, for the agent's task. While the workspace sleeps nothing is known.
    func checkout(_ repository: String?) async -> AgentTask.Checkout {
        var params: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
        if let repository { params["repository"] = .string(repository) }
        guard let status = try? await ask("git.status", params) else { return AgentTask.Checkout() }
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
