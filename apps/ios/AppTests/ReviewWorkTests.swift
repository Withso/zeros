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
        #expect(await server.calls.count == 3)
        #expect(await server.calls.allSatisfy { $0.repository == "org/api" })
        #expect(page.rows.map(\.id) == ["github:T1", "review:2"])
        let held = try #require(page.rows.first)
        #expect(page.count == 3)
        await server.edit()
        await reviews.read(pull, transport: server)
        #expect(!reviews.canAdd(held, to: pull))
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
        let comment = try #require(ReviewComment.all(threads.result, [], reading: ReviewRow.visibleBody).first)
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
        #expect(file == comment.document(repository: "org/api", number: 7, reading: ReviewRow.visibleBody))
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

    @Test func queuedEditsKeepTheReferenceAndAddingAgainUpdatesTheFile() async throws {
        let server = ReviewScript()
        func row() async throws -> ReviewRow {
            let threads: CloudGithubReply<CloudReviewThreads> = try await server.github(chat.workspace, .inlineReview(7))
            let comment = try #require(ReviewComment.all(threads.result, [], reading: ReviewRow.visibleBody).first)
            return ReviewRow(comment: comment, reference: comment.reference(repository: "org/api", number: 7))
        }
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let model = ComposerModel(key: chat, files: AttachmentFiles(directory: folder))
        await model.load()
        let first = try await row()
        model.addReview(first.comment, reference: first.reference, label: first.label, detail: first.place)
        for _ in 0..<500 where model.items.first?.file == nil { try await Task.sleep(for: .milliseconds(10)) }
        var item = try #require(model.items.first)
        item.state = .uploaded(path: "a/file.md", absolutePath: "/w/a/file.md")
        let sent = ComposerMessage(ComposerText("Please fix"), items: [item])
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "queued", agentId: .claude, prompt: sent.prompt,
                                         startedAt: 0, bubble: sent.bubble)
        await model.settled()
        try await model.files.sweep(chat.workspace.account, keeping: [item.id], before: .distantFuture)
        let editing = ComposerModel(key: chat, files: model.files)
        await editing.beginEditing(request)
        #expect(editing.items.first?.review == first.reference)
        await server.edit()
        let next = try await row()
        for field in [model, editing] {
            field.addReview(next.comment, reference: next.reference, label: next.label, detail: next.place)
            #expect(field.items.count == 1)
            for _ in 0..<500 where field.items.first?.file == nil { try await Task.sleep(for: .milliseconds(10)) }
            let updated = try #require(field.items.first)
            #expect(updated.id != item.id)
            let file = try #require(field.url(of: updated))
            #expect(try String(contentsOf: file, encoding: .utf8).contains("> Changed"))
        }
    }

    @Test func aDeletedSideChatKeepsItsQueuedReviewAndQuotePreviews() async throws {
        let threads: CloudGithubReply<CloudReviewThreads> = try await ReviewScript().github(chat.workspace, .inlineReview(7))
        let comment = try #require(ReviewComment.all(threads.result, [], reading: ReviewRow.visibleBody).first)
        let row = ReviewRow(comment: comment, reference: comment.reference(repository: "org/api", number: 7))
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let old = ComposerModel(key: chat, files: AttachmentFiles(directory: folder))
        await old.load()
        old.addReview(comment, reference: row.reference, label: row.label, detail: row.place)
        old.addQuote("Selected words", answer: "answer")
        try await sessionWait { old.items.count == 2 && old.items.allSatisfy { $0.file != nil } }
        var items = old.items
        for index in items.indices {
            let path = AttachmentPolicy.path(id: items[index].id, name: items[index].name)
            items[index].state = .uploaded(path: path, absolutePath: "/workspace/" + path)
        }
        let words = ComposerMessage(ComposerText("Please fix"), items: items)
        let prefix = SessionSideChat.opening + ">\nEarlier work\n</context_handoff>\n\nUser message:\n"
        let content = SendContent(text: words.text, attachments: words.attachments).continued(prefix, shown: words.text)
        let request = CloudPromptRequest(chatId: chat.chatID, userMessageId: "queued", agentId: .claude,
                                         prompt: content.prompt, startedAt: 0, bubble: content.bubble)
        let entry = QueuedSend(try CloudPendingSend(request), id: "queued", text: words.text,
                               attachments: content.names, createdAt: .now)
        let key = ChatCacheKey(workspace: chat.workspace, chatID: "new")
        let new = ComposerModel(key: key, files: old.files)
        try await new.recover([entry], edit: nil, field: ComposerDraft(changedAt: .now), from: chat)
        #expect(new.text.sent == "Please fix")
        #expect(new.items.first?.review == row.reference)
        #expect(await old.files.review(items[0].id, in: key)?.reference == row.reference)
        let quote = try #require(new.items.last)
        #expect(quote.quotedAnswer(in: key.chatID) == nil)
        let preview = try #require(new.url(of: quote))
        #expect(try String(contentsOf: preview, encoding: .utf8) == "Selected words")
    }

    @Test func attachmentsHideCommentsExceptInsideCode() throws {
        let text = """
        Use defaults <!-- hidden
        across lines --> and `<!-- example -->`
        ~~~html
        <!-- fenced -->
        ~~~
        """
        let words = ReviewRow.visibleBody(text)
        #expect(!words.contains("hidden") && !words.contains("across lines"))
        #expect(words.contains("<!-- example -->") && words.contains("<!-- fenced -->"))
        #expect(ReviewRow.visibleBody("<!-- internal -->\n   ").isEmpty)
    }

    @Test func notesAndCodeRespectWhicheverOpenedFirst() {
        let note = "<!--\n~~~html\n-->\nKeep this <!-- hidden -->"
        #expect(ReviewRow.visibleBody(note) == "Keep this")
        let code = "~~~html\n<!-- literal\n~~~"
        #expect(ReviewRow.visibleBody(code + "\nKeep this <!-- hidden -->") == code + "\nKeep this")
        #expect(ReviewRow.visibleBody(note + "\n\n" + code).hasSuffix(code))
        #expect(ReviewRow.visibleBody("<!--\n> - ~~~\n>   -->\nAfter <!-- hidden -->") == "After")
    }

    @Test func longReferencesFallBackToPlainWords() {
        let body = String(repeating: "See [link][a] ", count: 300) + "\n\n[a]: https://example.org/" + String(repeating: "x", count: 5000)
        let blocks = ReviewRow.blocks(body)
        let plain = blocks == [.text(AttributedString(body))]
        #expect(plain)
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

actor ReviewScript: WorkspaceActions {
    private let head: String, base: String
    init(head: String = "a", base: String = "b") { self.head = head; self.base = base }

    private(set) var calls: [CloudGithubCall] = []
    private var edited = false
    func edit() { edited = true }
    private var denied = false
    func deny() { denied = true }
    private var resolved = false
    func resolve() { resolved = true }

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        calls.append(call)
        if denied && call.op != .reviews { throw CloudRefusal(status: 409, code: "github_authorization_expired") }
        let result: CloudJSONValue
        if call.op == .commits {
            result = [["sha": .string(head), "message": "Update", "date": 2]]
        } else if call.op == .reviews {
            if resolved { throw URLError(.timedOut) }
            result = [["kind": "review", "id": 2, "author": "Jonas", "createdAt": 3, "body": "Looks good"]]
        } else {
            result = ["headSha": .string(head), "baseSha": .string(base), "threadsTruncated": false, "threads": [
                ["id": "T1", "path": "App/Activity.swift", "side": "RIGHT", "line": 42, "isResolved": .bool(resolved),
                 "isOutdated": false, "commentsTruncated": false, "comments": [
                    ["id": "C1", "author": ["login": "Maya", "kind": "human"], "body": "<!-- hidden -->\nTry `shared`", "createdAt": 1],
                    ["id": "C2", "author": ["login": "Jonas", "kind": "human"], "body": edited ? "Changed" : "Agreed", "createdAt": 2],
                 ]],
            ]]
        }
        let reply: CloudJSONValue = ["authority": ["repository": "org/api"], "result": result]
        return try JSONDecoder().decode(CloudGithubReply<Answer>.self, from: JSONEncoder().encode(reply))
    }
}
