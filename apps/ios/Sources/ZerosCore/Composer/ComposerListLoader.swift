import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The workspace's own answer that it won't do what was asked. The live connection throws it, so that the loader can
/// tell a runtime that is older than a question from one that has trouble with it.
public struct WorkspaceRefusal: Error, Sendable, Equatable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

/// The lists behind "@", "/", "#" and Tools for one workspace. A view reads one for as long as it shows it:
///
///     for await state in await loader.files(query) { self.state = state }
///
/// Files, skills and tools come from the running workspace and fail while it sleeps; nothing here wakes it. Pull
/// requests come from the server.
public final class ComposerListLoader: Sendable {
    private struct Repository { let name: String, folder: String }
    private struct ToolsQuestion: Hashable { let agent: String, execution: String }

    private let files: ListLane<String, [String], [PathMention]>
    private let skills: ListLane<String, [WorkspaceSkill], [WorkspaceSkill]>
    private let pullRequests: ListLane<String, [RepositoryPullRequest], [RepositoryPullRequest]>
    private let tools: ListLane<ToolsQuestion, SessionToolList, SessionToolList>
    private let firstRepository: String
    private let folderFiles: @Sendable (String) async throws -> [PathMention]

    /// `live` is one WORKSPACE_REQUEST over this workspace's live connection. It throws a `WorkspaceRefusal` when the
    /// workspace says no, and anything else when there is no answer. `fetch` is one signed request to the server, which
    /// throws for every status but a 2xx.
    public init(api: URL, workspace: CloudWorkspaceDocument,
                live: @escaping @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                                  _ timeout: Duration) async throws -> CloudJSONValue,
                fetch: @escaping @Sendable (URLRequest) async throws -> Data,
                now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        let (id, organization) = (workspace.id, workspace.organizationId)
        let repositories = Self.repositories(of: workspace)
        let first = repositories.first?.name ?? workspace.repository
        firstRepository = first
        folderFiles = { folder in
            var params: [String: CloudJSONValue] = ["workspaceId": .string(id), "includeIgnored": true, "limit": .integer(100_000)]
            var prefix = ""
            if repositories.count > 1 {
                guard let repository = repositories.first(where: { folder == $0.folder || folder.hasPrefix($0.folder + "/") })
                else { return [] }
                params["repository"] = .string(repository.name)
                prefix = repository.folder + "/"
            }
            let answer = try await live("file.tree", params, .seconds(10))
            guard let files = answer["files"]?.array else { throw UnreadableList() }
            let start = folder + "/"
            return files.compactMap { file in
                guard let path = file.string, !path.hasSuffix("/") else { return nil }
                let full = prefix + path
                guard full.hasPrefix(start) else { return nil }
                return PathMention(entry: WorkspacePath(full), matches: [])
            }
        }

        // The freshness of each kind is the Mac's.
        files = ListLane(freshFor: .seconds(2), now: now, sleep: sleep, load: { query in
            try await Self.paths(query, workspace: id, repositories, live)
        }, state: { query, paths in
            Self.state(PathRanking.mentions(PathRanking.entries(files: paths), query: query))
        }, guess: { query, known in
            // Without words any file fits, so there is nothing to guess.
            guard !query.isEmpty else { return nil }
            let rows = PathRanking.mentions(PathRanking.entries(files: Array(Set(known.joined()))), query: query)
            return rows.isEmpty ? nil : rows
        })
        skills = ListLane(freshFor: .seconds(10), now: now, sleep: sleep, load: { agent in
            try WorkspaceSkill.list(await live("skills.list", ["workspaceId": .string(id), "agentId": .string(agent)],
                                               .seconds(10)))
        }, state: { Self.state($1) })
        pullRequests = ListLane(freshFor: .seconds(30), now: now, sleep: sleep, load: { repository in
            let everyOpen = try RepositoryPullRequests.openRequest(api: api, organizationID: organization,
                                                                   repository: repository)
            let ofBranch = try RepositoryPullRequests.branchRequest(api: api, workspaceID: id,
                                                                    repository: repository == first ? nil : repository)
            async let open = RepositoryPullRequests.open(fetch(everyOpen))
            async let branch = RepositoryPullRequests.branch(fetch(ofBranch))
            // A workspace without a branch yet has no answer to the second, which is no reason to show nothing.
            let own = (try? await branch) ?? []
            do {
                return RepositoryPullRequests.merged(open: try await open, branch: own)
            } catch {
                guard !own.isEmpty else { throw error }
                return RepositoryPullRequests.merged(open: [], branch: own)
            }
        }, state: { Self.state($1) })
        let reader = ToolsReader(live: live)
        tools = ListLane(freshFor: .seconds(5), every: .seconds(5), keepOnFailure: false, now: now, sleep: sleep, load: { question in
            try await reader.read(SessionToolList.params(workspaceID: id, agent: question.agent,
                                                         execution: question.execution))
        }, state: { $1.tools.isEmpty ? .empty($1) : .rows($1) })
    }

    // MARK: The lists

    /// Files and folders for the words after "@", the best eight. While the workspace looks, those among the files it
    /// already told about.
    public func files(_ query: String) async -> AsyncStream<ComposerListState<[PathMention]>> {
        await files.open(PathRanking.normalized(query))
    }

    /// The folder's whole subtree in the workspace's order. The ranked list for typing stops at eight.
    public func contents(of folder: String) async throws -> [PathMention] {
        try await folderFiles(folder)
    }

    /// The skills for `SlashCommands.list`, which has its other commands without them.
    public func skills(agent: String) async -> AsyncStream<ComposerListState<[WorkspaceSkill]>> {
        await skills.open(agent)
    }

    /// The pull requests for `RepositoryPullRequests.search`. `repository` is for a workspace of several; without it
    /// they are the first one's.
    public func pullRequests(repository: String? = nil)
        async -> AsyncStream<ComposerListState<[RepositoryPullRequest]>> {
        await pullRequests.open(repository ?? firstRepository)
    }

    /// What the agent of an open chat is connected to, asked again every five seconds while you look. `execution` is
    /// the agent's run, whose id the workspace gives when a chat is opened there.
    public func tools(agent: String, execution: String) async -> AsyncStream<ComposerListState<SessionToolList>> {
        await tools.open(ToolsQuestion(agent: agent, execution: execution))
    }

    /// The workspace says that something changed in it (`DB_CHANGED`), not what. `gitRefs` when it adds that branches
    /// did, as a push does.
    public func workspaceChanged(gitRefs: Bool = false) async {
        await files.outdate()
        await skills.outdate()
        if gitRefs { await pullRequests.outdate() }
    }

    /// For signing out, or when the workspace is gone. Every open list ends.
    public func forget() async {
        await forgetWorkspace()
        await pullRequests.forget()
    }

    /// The server can still answer for pull requests while the workspace sleeps.
    public func forgetWorkspace() async {
        await files.forget()
        await skills.forget()
        await tools.forget()
    }

    // MARK: Asking

    private static func state<Row>(_ rows: [Row]) -> ComposerListState<[Row]> {
        rows.isEmpty ? .empty(rows) : .rows(rows)
    }

    /// With the folder each has in the workspace. A workspace of one works in that repository itself.
    private static func repositories(of workspace: CloudWorkspaceDocument) -> [Repository] {
        (workspace.repositories ?? []).map { repository in
            let root = (workspace.root ?? "") + "/"
            let path = repository.checkoutPath
            let folder = path.hasPrefix(root) ? path.dropFirst(root.count) : path.split(separator: "/").last ?? ""
            return Repository(name: repository.repository, folder: String(folder))
        }
    }

    /// The best 64 files. The workspace looks through one repository at a time, so for several it is asked once for
    /// each, and their files get the folder they are in.
    private static func paths(_ query: String, workspace: String, _ repositories: [Repository],
                              _ live: @escaping @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                                                _ timeout: Duration) async throws -> CloudJSONValue)
        async throws -> [String] {
        let limit = 64
        let params: [String: CloudJSONValue] = ["workspaceId": .string(workspace), "limit": .integer(Int64(limit)),
                                                "includeIgnored": .bool(true), "query": .string(query)]
        @Sendable func ask(_ more: [String: CloudJSONValue] = [:]) async throws -> [String] {
            let answer = try await live("file.tree", params.merging(more) { $1 }, .seconds(10))
            guard let files = answer["files"]?.array else { throw UnreadableList() }
            return files.compactMap(\.string)
        }
        guard repositories.count > 1 else { return try await ask() }
        let all = try await withThrowingTaskGroup(of: [String].self) { group in
            for repository in repositories {
                group.addTask {
                    try await ask(["repository": .string(repository.name)]).map { repository.folder + "/" + $0 }
                }
            }
            return try await group.reduce(into: []) { $0 += $1 }
        }
        return PathRanking.files(all, query: query, limit: limit)
    }
}

/// Asks for a chat's tools by the newest name the workspace's runtime knows, and remembers which one that is.
private actor ToolsReader {
    private let live: @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                             _ timeout: Duration) async throws -> CloudJSONValue
    private var known = 0

    init(live: @escaping @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                               _ timeout: Duration) async throws -> CloudJSONValue) {
        self.live = live
    }

    func read(_ params: [String: CloudJSONValue]) async throws -> SessionToolList {
        for index in known..<SessionToolList.operations.count {
            let operation = SessionToolList.operations[index]
            do {
                return try SessionToolList(await live(operation, params, .seconds(12)))
            } catch let refusal as WorkspaceRefusal where refusal.isUnknown(operation)
                && index + 1 < SessionToolList.operations.count {
                known = max(known, index + 1)
            }
        }
        throw UnreadableList()
    }
}

private extension WorkspaceRefusal {
    func isUnknown(_ operation: String) -> Bool {
        code == "CLOUD_V2_UNSUPPORTED" || code == "VALIDATION_FAILED" && message == "unknown workspace op: " + operation
    }
}
