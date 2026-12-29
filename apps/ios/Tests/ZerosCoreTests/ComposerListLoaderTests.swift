import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import ZerosCore

/// Moves only when the test moves it.
private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var time = ContinuousClock.now

    func now() -> ContinuousClock.Instant { lock.withLock { time } }
    func pass(_ duration: Duration) { lock.withLock { time += duration } }
}

/// Stands in for the workspace and the server. A request waits until the test answers it, and a pause until the test
/// ends it.
private actor Desk {
    struct Request: Sendable, Equatable { let op: String, params: [String: CloudJSONValue] }
    private struct Refused: Error {}

    private(set) var requests: [Request] = []
    private var waiting: [(request: Request, answer: CheckedContinuation<CloudJSONValue, any Error>)] = []
    private var pauses: [CheckedContinuation<Void, Never>] = []

    func ask(_ op: String, _ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
        let request = Request(op: op, params: params)
        requests.append(request)
        return try await withCheckedThrowingContinuation { waiting.append((request, $0)) }
    }

    /// The oldest request without an answer, once there is one.
    func next() async throws -> Request {
        for _ in 0..<5_000 {
            if let first = waiting.first { return first.request }
            try await Task.sleep(for: .milliseconds(1))
        }
        throw Refused()
    }

    func answer(_ json: String) async throws { try await answer(json) { _ in true } }

    func refuse(_ error: any Error = URLError(.timedOut)) async throws {
        _ = try await next()
        waiting.removeFirst().answer.resume(throwing: error)
    }

    /// Answers the oldest that asks for this, once there is one.
    func answer(_ json: String, where isIt: @Sendable (Request) -> Bool) async throws {
        for _ in 0..<5_000 {
            if let index = waiting.firstIndex(where: { isIt($0.request) }) {
                let value = try JSONDecoder().decode(CloudJSONValue.self, from: Data(json.utf8))
                waiting.remove(at: index).answer.resume(returning: value)
                return
            }
            try await Task.sleep(for: .milliseconds(1))
        }
        throw Refused()
    }

    func pause() async { await withCheckedContinuation { pauses.append($0) } }

    func endPause() async throws {
        for _ in 0..<5_000 where pauses.isEmpty { try await Task.sleep(for: .milliseconds(1)) }
        guard !pauses.isEmpty else { throw Refused() }
        pauses.removeFirst().resume()
    }
}

struct ComposerListLoaderTests {
    private let desk = Desk()
    private let clock = TestClock()

    private func loader(_ more: [String: Any] = [:]) throws -> ComposerListLoader {
        let url = try #require(Bundle.module.url(forResource: "workspace-detail-response", withExtension: "json",
                                                 subdirectory: "Fixtures"))
        let reply = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let fields = try #require(reply["workspace"] as? [String: Any]).merging(more) { $1 }
        let workspace = try JSONDecoder().decode(CloudWorkspaceDocument.self,
                                                 from: JSONSerialization.data(withJSONObject: fields))
        let (desk, clock) = (desk, clock)
        let api = try #require(URL(string: "https://api.example.com"))
        return ComposerListLoader(api: api, workspace: workspace, live: { op, params, _ in
            try await desk.ask(op, params)
        }, fetch: { request in
            try await JSONEncoder().encode(desk.ask(request.httpMethod ?? "", [
                "path": .string(request.url?.path ?? ""),
                "body": .string(String(decoding: request.httpBody ?? Data(), as: UTF8.self)),
            ]))
        }, now: { clock.now() }, sleep: { _ in await desk.pause() })
    }

    /// Follows a list and gives its next state that differs from the one before.
    private final class Reader<List: Sendable & Equatable> {
        private var states: AsyncStream<ComposerListState<List>>.Iterator
        private var last: ComposerListState<List>?

        init(_ stream: AsyncStream<ComposerListState<List>>) { states = stream.makeAsyncIterator() }

        func next() async -> ComposerListState<List>? {
            while let state = await states.next() {
                if state != last { last = state; return state }
            }
            return nil
        }
    }

    private func names(_ state: ComposerListState<[PathMention]>?) -> [String]? {
        if case .rows(let rows) = state { rows.map(\.pill.copied) } else { nil }
    }

    @Test func folderUsesOnlyItsRepositoryAndWholePath() async throws {
        let loader = try loader(["root": "/home/user/shop", "repositories": [
            ["repository": "acme/web", "checkoutPath": "/home/user/shop/web", "branch": "b", "baseBranch": "main"],
            ["repository": "acme/api", "checkoutPath": "/home/user/shop/api", "branch": "b", "baseBranch": "main"],
        ]])
        async let files = loader.contents(of: "api/App/Design")
        let request = try await desk.next()
        #expect(request.op == "file.tree" && request.params["repository"] == .string("acme/api"))
        #expect(request.params["query"] == nil)
        try await desk.answer(#"{"files":["Other/Design/a","App/DesignOld/b","App/Design/c","App/Design/sub/d"]}"#)
        let paths = try await files
        #expect(paths.map(\.entry.path) == ["api/App/Design/c", "api/App/Design/sub/d"])
    }

    @Test func aListIsLoadedOnceAndThenFreshForTwoSeconds() async throws {
        let loader = try loader()
        let first = Reader(await loader.files(" ./Main "))
        #expect(await first.next() == .loading)
        #expect(try await desk.next().op == "file.tree")
        #expect(try await desk.next().params == ["workspaceId": .string("44444444-4444-4444-8444-444444444444"),
                                                 "limit": .integer(64), "includeIgnored": .bool(true),
                                                 "query": .string("main")])
        try await desk.answer(#"{"files":["src/main.swift","docs/domain.md"]}"#)
        #expect(names(await first.next()) == ["src/main.swift", "docs/domain.md"])

        clock.pass(.seconds(1))
        let second = Reader(await loader.files("main"))
        #expect(names(await second.next())?.count == 2)
        #expect(await first.next() == nil)
        #expect(await desk.requests.count == 1)

        // Older than that it stays visible while the workspace is asked again.
        clock.pass(.seconds(2))
        let third = Reader(await loader.files("main"))
        #expect(names(await third.next())?.count == 2)
        try await desk.answer(#"{"files":[]}"#)
        #expect(await third.next() == .empty([]))
    }

    @Test func typingFastAsksOnlyForTheNewest() async throws {
        let loader = try loader()
        _ = await loader.files("m")
        _ = try await desk.next()
        _ = await loader.files("ma")
        _ = await loader.files("mai")
        let last = Reader(await loader.files("main"))
        #expect(await last.next() == .loading)
        try await desk.answer(#"{"files":["src/main.swift","src/map.swift"]}"#)
        #expect(try await desk.next().params["query"] == .string("main"))
        try await desk.answer(#"{"files":["src/main.swift","b/main.c"]}"#)
        #expect(names(await last.next()) == ["b/main.c", "src/main.swift"])
        #expect(await desk.requests.count == 2)
    }

    @Test func knownFilesAnswerTheNextLetterAtOnce() async throws {
        let loader = try loader()
        let first = Reader(await loader.files("m"))
        #expect(await first.next() == .loading)
        try await desk.answer(#"{"files":["src/main.swift","src/map.swift"]}"#)
        _ = await first.next()
        let second = Reader(await loader.files("main"))
        #expect(names(await second.next()) == ["src/main.swift"])
        // Without an answer they stay.
        try await desk.refuse()
        #expect(await desk.requests.count == 2)
        let third = Reader(await loader.files("zzz"))
        #expect(await third.next() == .loading)
    }

    @Test func aFailureShowsOnlyWhenThereIsNothingElse() async throws {
        let loader = try loader()
        let first = Reader(await loader.skills(agent: "claude"))
        #expect(await first.next() == .loading)
        #expect(try await desk.next() == .init(op: "skills.list", params: [
            "workspaceId": .string("44444444-4444-4444-8444-444444444444"), "agentId": .string("claude"),
        ]))
        try await desk.refuse()
        #expect(await first.next() == .failed)

        let second = Reader(await loader.skills(agent: "claude"))
        #expect(await second.next() == .loading)
        try await desk.answer(#"{"skills":[{"id":"a","name":"a","description":"A","content":"long"}]}"#)
        let skill = WorkspaceSkill(id: "a", name: "a", description: "A")
        #expect(await second.next() == .rows([skill]))

        clock.pass(.seconds(11))
        let third = Reader(await loader.skills(agent: "claude"))
        #expect(await third.next() == .rows([skill]))
        try await desk.answer(#"{"nonsense":true}"#)
        await loader.workspaceChanged()
        try await desk.answer(#"{"skills":[]}"#)
        #expect(await third.next() == .empty([]))
    }

    @Test func aChangeReloadsAnOpenListAndDistrustsTheAnswerOnItsWay() async throws {
        let loader = try loader()
        let list = Reader(await loader.files("main"))
        #expect(await list.next() == .loading)
        _ = try await desk.next()
        await loader.workspaceChanged()
        try await desk.answer(#"{"files":["old/main.c"]}"#)
        #expect(names(await list.next()) == ["old/main.c"])
        try await desk.answer(#"{"files":["new/main.c"]}"#)
        #expect(names(await list.next()) == ["new/main.c"])
        #expect(await desk.requests.count == 2)
    }

    @Test func aListNobodyReadsIsNotAskedForAgain() async throws {
        let loader = try loader()
        let reading = Task { for await _ in await loader.files("main") {} }
        try await desk.answer(#"{"files":["main.c"]}"#)
        reading.cancel()
        await reading.value
        try await Task.sleep(for: .milliseconds(100))
        await loader.workspaceChanged()
        try await Task.sleep(for: .milliseconds(100))
        #expect(await desk.requests.count == 1)
        let list = Reader(await loader.files("main"))
        #expect(names(await list.next()) == ["main.c"])
        _ = try await desk.next()
        #expect(await desk.requests.count == 2)
    }

    @Test func severalRepositoriesAreAskedOneByOneAndRankedTogether() async throws {
        let loader = try loader(["root": "/home/user/shop", "repositories": [
            ["repository": "acme/web", "checkoutPath": "/home/user/shop/web", "branch": "b", "baseBranch": "main"],
            ["repository": "acme/api", "checkoutPath": "/home/user/shop/api", "branch": "b", "baseBranch": "main"],
        ]])
        let list = Reader(await loader.files("main"))
        #expect(await list.next() == .loading)
        try await desk.answer(#"{"files":["src/main.go"]}"#) { $0.params["repository"] == .string("acme/api") }
        try await desk.answer(#"{"files":["main.ts"]}"#) { $0.params["repository"] == .string("acme/web") }
        #expect(names(await list.next()) == ["web/main.ts", "api/src/main.go"])

        let pullRequests = Reader(await loader.pullRequests(repository: "acme/api"))
        #expect(await pullRequests.next() == .loading)
        try await desk.answer(#"{"result":[]}"#) { request in
            guard request.op == "POST", case .string(let body) = request.params["body"] else { return false }
            return body.contains("acme") && body.contains("api")
        }
        try await desk.answer(#"{"pullRequests":[]}"#) { request in
            request.params["path"]?.string?.hasSuffix("/acme/api/pulls") == true
        }
        #expect(await pullRequests.next() == .empty([]))
    }

    @Test func pullRequestsShowWhenOneOfTheTwoAnswersIsMissing() async throws {
        let loader = try loader()
        let list = Reader(await loader.pullRequests())
        #expect(await list.next() == .loading)
        for _ in 0..<2 {
            if try await desk.next().op == "GET" {
                try await desk.answer(#"{"pullRequests":[{"number":4,"title":"Four","isDraft":false}]}"#)
            } else {
                try await desk.refuse()
            }
        }
        #expect(await list.next() == .rows([RepositoryPullRequest(number: 4, title: "Four", state: .open)]))

        await loader.workspaceChanged()
        #expect(await desk.requests.count == 2)
        await loader.workspaceChanged(gitRefs: true)
        for _ in 0..<2 {
            if try await desk.next().op == "GET" { try await desk.refuse() }
            else { try await desk.answer(#"{"result":[{"number":3,"title":"Three","state":"merged"}]}"#) }
        }
        #expect(await list.next() == .rows([RepositoryPullRequest(number: 3, title: "Three", state: .merged)]))
    }

    @Test func toolsFallBackToTheNameAnOlderRuntimeKnowsAndAreReadAgain() async throws {
        let loader = try loader()
        let list = Reader(await loader.tools(agent: "codex", execution: "run-1"))
        #expect(await list.next() == .loading)
        #expect(try await desk.next().params["sessionId"] == .string("run-1"))
        try await desk.refuse(WorkspaceRefusal(code: "CLOUD_V2_UNSUPPORTED", message: "Not yet."))
        try await desk.refuse(WorkspaceRefusal(code: "VALIDATION_FAILED",
                                               message: "unknown workspace op: tools.session.labeledInventory"))
        #expect(try await desk.next().op == "tools.session.countedInventory")
        try await desk.answer(#"{"state":"ready","entries":[{"id":"a","name":"a","status":"connecting"}]}"#)
        guard case .rows(let first) = await list.next() else { throw UnreadableList() }
        #expect(first.tools.map(\.state) == [.connecting])

        try await desk.endPause()
        #expect(try await desk.next().op == "tools.session.countedInventory")
        try await desk.answer(#"{"state":"ready","entries":[{"id":"a","name":"a","status":"connected"}]}"#)
        guard case .rows(let second) = await list.next() else { throw UnreadableList() }
        #expect(second.tools.map(\.state) == [.connected])

        // Trouble isn't age: the same name is asked again.
        try await desk.endPause()
        try await desk.refuse(WorkspaceRefusal(code: "INTERNAL", message: "No."))
        try await desk.endPause()
        #expect(await list.next() == .failed)
        try await desk.answer(#"{"state":"unsupported","entries":[]}"#)
        guard case .empty = await list.next() else { throw UnreadableList() }
    }

    @Test func forgettingEndsEveryListAndDropsLateAnswers() async throws {
        let loader = try loader()
        let list = Reader(await loader.files("main"))
        #expect(await list.next() == .loading)
        _ = try await desk.next()
        await loader.forget()
        #expect(await list.next() == nil)
        try await desk.answer(#"{"files":["main.c"]}"#)
        let again = Reader(await loader.files("main"))
        #expect(await again.next() == .loading)
    }
}
