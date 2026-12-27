import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct ReviewWorkTests {
    private let chat = ChatCacheKey(environment: "fixture", accountID: "viewer", organizationID: "org", workspaceID: "work", chatID: "chat")

    @Test func readsKeepTheRightConversationAndNeverMixPullRequests() async throws {
        let server = ReviewScript()
        var recorded = try state(7)
        let pull = PullRequestWork(workspace: chat.workspace, repository: "org/api", transport: FixtureTransport(),
                                   now: Date.init) { recorded }
        let reviews = ReviewWork()
        async let first: Void = reviews.read(pull, transport: server)
        async let second: Void = reviews.read(pull, transport: server)
        _ = await (first, second)
        let page = try #require(reviews.page(pull))
        #expect(await server.calls.count == 2)
        #expect(await server.calls.allSatisfy { $0.repository == "org/api" })
        #expect(page.rows.map(\.id) == ["github:T1", "review:2"])
        let held = try #require(page.rows.first)
        await server.resolve()
        await reviews.read(pull, transport: server)
        #expect(reviews.page(pull)?.rows.map(\.id) == ["review:2"])
        #expect(held.comment.first.body.hasPrefix("<!--"))
        recorded = try state(8)
        #expect(reviews.page(pull) == nil)
        recorded = try state(7)
        await server.deny()
        await reviews.read(pull, transport: server)
        #expect(reviews.page(pull) == nil)
    }

    @Test func oneTileSendsTheWholeThreadAndRestoresItsReference() async throws {
        let server = ReviewScript()
        let threads: CloudGithubReply<CloudReviewThreads> = try await server.github(chat.workspace, .inlineReview(7))
        let comment = try #require(ReviewComment.all(threads.result, []).first)
        let row = ReviewRow(comment: comment, reference: comment.reference(repository: "org/api", number: 7))
        #expect(row.label == "Maya: Try shared")
        #expect(row.place == "Activity.swift, line 42")
        #expect(row.preview.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let model = ComposerModel(key: chat, files: AttachmentFiles(directory: folder))
        await model.load()
        for _ in 0..<2 { model.addReview(comment, reference: row.reference, label: row.label, detail: row.place) }
        #expect(model.items.count == 1)
        for _ in 0..<500 where model.items.first?.file == nil { try await Task.sleep(for: .milliseconds(10)) }
        let item = try #require(model.items.first)
        let url = try #require(model.url(of: item))
        let file = try String(contentsOf: url, encoding: .utf8)
        #expect(file == comment.document(repository: "org/api", number: 7))
        #expect(file.hasSuffix("**Jonas**:\n> Agreed\n"))
        let restored = try JSONDecoder().decode(ComposerItem.self, from: JSONEncoder().encode(item))
        #expect(restored.review == row.reference)
        while model.room > 0 {
            let extra = ComposerItem(id: UUID().uuidString, kind: .file, name: "a", detail: "", mimeType: "text/plain", size: 1)
            guard model.hold(extra) else { break }
        }
        model.addReview(comment, reference: row.reference, label: row.label, detail: row.place)
        #expect(model.note == nil)
        model.addReview(comment, reference: comment.reference(repository: "org/web", number: 7), label: row.label, detail: row.place)
        #expect(model.note == .leftOut(1))
    }

    @Test func readingPicturesNeverCreatesAnImageView() {
        let blocks = ReviewRow.blocks("""
        <!-- hidden
        until here -->
        > ![Badge](https://example.invalid/pixel.png)

        <img src="https://example.invalid/avatar" alt="Avatar">

        ```suggestion
        use(shared)
        ```
        """)
        #expect(blocks == [.quote([.text(AttributedString("Badge"))]), .text(AttributedString("Avatar")),
                           .code("use(shared)", language: "suggestion")])
    }

    private func state(_ number: Int64) throws -> CloudGithubRepositoryState {
        let row: CloudJSONValue = ["repositoryId": "1", "baseBranch": "main", "prNumber": .integer(number), "prState": "ready"]
        return try JSONDecoder().decode(CloudGithubRepositoryState.self, from: JSONEncoder().encode(row))
    }
}

private actor ReviewScript: WorkspaceActions {
    private(set) var calls: [CloudGithubCall] = []
    private var denied = false
    func deny() { denied = true }
    private var resolved = false
    func resolve() { resolved = true }

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        calls.append(call)
        if denied { throw CloudRefusal(status: 403, code: "forbidden") }
        let result: CloudJSONValue
        if call.op == .reviews {
            if resolved { throw URLError(.timedOut) }
            result = [["kind": "review", "id": 2, "author": "Jonas", "createdAt": 3, "body": "Looks good"]]
        } else {
            result = ["headSha": "a", "baseSha": "b", "threadsTruncated": false, "threads": [
                ["id": "T1", "path": "App/Activity.swift", "side": "RIGHT", "line": 42, "isResolved": .bool(resolved),
                 "isOutdated": false, "commentsTruncated": false, "comments": [
                    ["id": "C1", "author": ["login": "Maya", "kind": "human"], "body": "<!-- hidden -->\nTry `shared`", "createdAt": 1],
                    ["id": "C2", "author": ["login": "Jonas", "kind": "human"], "body": "Agreed", "createdAt": 2],
                 ]],
            ]]
        }
        let reply: CloudJSONValue = ["authority": ["repository": "org/api"], "result": result]
        return try JSONDecoder().decode(CloudGithubReply<Answer>.self, from: JSONEncoder().encode(reply))
    }
}
