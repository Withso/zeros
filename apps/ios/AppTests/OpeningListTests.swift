import Foundation
import Observation
import Synchronization
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct OpeningListTests {
    private let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")

    private func first(_ words: String, example: String = "ready", files: [PromptAttachment] = [],
                       context: String? = nil) async throws -> String? {
        let server = FixtureTransport()
        await server.useListExample(example)
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: server, cache: GRDBChatCache.inMemory(),
                                       isPersonal: false, now: Date.init)
        let workspace = owner.workspace(FixtureTransport.writableID)
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(workspace)
        let key = try #require(scope.workspaces.startSession(in: workspace))
        let store = try #require(scope.chats.store(for: key))
        if let context { store.sender.preamble = .saved(context) }
        try await store.sender.send(words, attachments: files, options: SendOptions())
        await store.sender.posting?.value
        await store.summaryLookup?.value
        if example != "refused" { try #require(store.created) }
        if example == "concurrent" { #expect(scope.workspaces.session(key)?.chat.title == "Already chosen") }
        if example == "legacy-renamed" { #expect(scope.workspaces.session(key)?.chat.title == "My title") }
        return await server.listNames[key.chatID]
    }

    @Test func onlyVisibleOpeningWordsNameTheChat() async throws {
        let hidden = "<context_handoff from=\"Notes\" kind=\"side_chat\">\nHidden transcript\n</context_handoff>\n\nUser message:\n"
        let file = PromptAttachment(id: "notes", name: "notes.txt", content: .text("Never use these file contents"))
        let text = "https://example.invalid/secret\n# **Fix** the ht\u{200D}tps://example.invalid/hidden _small_ field today! Next time"
        #expect(try await first(text, files: [file], context: hidden) == "Fix the small field today! Next")
        #expect(try await first("  #The   red\u{202E} pencil?!\nLeave this out") == "The red pencil")
        #expect(try await first(String(repeating: "界", count: 61)) == String(repeating: "界", count: 59) + "…")
        #expect(try await first("", files: [file]) == nil)
    }

    @Test func confirmationAfterTheTurnEndsStillNamesIt() async throws {
        #expect(try await first("Keep this first name", example: "lost") == "Keep this first name")
    }

    @Test func onlyTheSuggestionHasTheServerGuard() async throws {
        let encoder = JSONEncoder(), decoder = JSONDecoder()
        let automatic = try decoder.decode(CloudJSONValue.self, from: encoder.encode(CloudChatEdit.suggestTitle("First")))
        let manual = try decoder.decode(CloudJSONValue.self, from: encoder.encode(CloudChatEdit.rename("Chosen")))
        #expect(automatic == ["title": "First", "onlyIfUntitled": true])
        #expect(manual == ["title": "Chosen"])
        #expect(try await first("Suggestion", example: "concurrent") == nil)
    }

    @Test func onlyAnOlderServerGetsAPlainRenameAfterAnotherCheck() async throws {
        #expect(try await first("Suggestion", example: "legacy") == "Suggestion")
        #expect(try await first("Suggestion", example: "legacy-renamed") == nil)
        #expect(try await first("Suggestion", example: "lost-title") == nil)
    }

    @Test func theUpgradeCarriesTheFeaturesAndTicketProtocols() throws {
        let ticket = CloudBridgeTicket(url: "wss://relay.example.invalid", protocols: ["bridge", "ticket"], expiresAt: "")
        let request = WebSocketBridge.request(url: try #require(ticket.socketURL), protocols: ticket.offeredProtocols)
        #expect(request.value(forHTTPHeaderField: "Sec-WebSocket-Protocol") == ticket.offeredProtocols.joined(separator: ", "))
        let features = try #require(request.value(forHTTPHeaderField: "X-Zeros-Client-Features"))
        for name in ["setup-rerun-v1", "interaction-result-v1", "context-compact-v1", "attachment-resume-v1"] {
            #expect(features.contains(name))
        }
    }

    @Test func aNameAddedAfterTheFirstListWins() async throws {
        #expect(try await first("Late fallback", example: "renamed") == nil)
    }

    private func stores(_ cache: GRDBChatCache) -> OrganizationStores {
        OrganizationStores(key: owner, generation: UUID(), transport: FixtureTransport(), cache: cache,
                           isPersonal: false, now: Date.init)
    }

    @Test func openingWordsWaitBehindAnEditAndSurviveARestart() async throws {
        let cache = GRDBChatCache.inMemory(), scope = stores(cache)
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-1")
        let draft = scope.workspaces.openingDraft(workspace)
        await draft.restore()
        draft.text = ComposerText("While opening")
        let composer = try #require(scope.chats.store(for: key)?.composer)
        await composer.load()
        composer.text = ComposerText("Ordinary")
        composer.beginEditing("Changed message")
        await draft.move(to: composer)
        #expect(composer.text.copied == "Changed message")
        #expect(try await cache.attachments.draft(key)?.text.copied == "Ordinary\n\nWhile opening")
        composer.endEditing()
        #expect(composer.text.copied == "Ordinary\n\nWhile opening")
        let other = stores(cache).workspaces.openingDraft(workspace)
        await other.restore()
        #expect(other.text.isBlank)
    }

    @Test func aListPreloadedByAnotherChatAlsoLoadsOpeningWords() async throws {
        let cache = GRDBChatCache.inMemory(), workspace = owner.workspace(FixtureTransport.writableID)
        let previous = stores(cache).workspaces.openingDraft(workspace)
        await previous.restore()
        previous.text = ComposerText("Before the list")
        await previous.settled()
        let next = stores(cache)
        await next.workspaces.load()
        await next.workspaces.loadSessions(in: workspace)
        #expect(next.workspaces.sessions(in: workspace)?.value != nil)
        #expect(next.workspaces.openingDraft(workspace).text.copied == "Before the list")
    }

    @Test func aFailedTransferLeavesTheOpeningWords() async throws {
        let cache = GRDBChatCache.inMemory(), scope = stores(cache)
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-1")
        let draft = scope.workspaces.openingDraft(workspace)
        await draft.restore()
        draft.text = ComposerText("Keep me")
        let files = AttachmentFiles(directory: URL(fileURLWithPath: "/dev/null"))
        let composer = ComposerModel(key: key, files: files)
        await composer.load()
        await draft.move(to: composer)
        #expect(draft.text.copied == "Keep me")
        #expect(composer.text.isBlank)
    }

    @Test func aFailedMoveCannotGiveTheWordsToAnotherChatEvenAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory(), files = cache.attachments
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "first")
        let first = ComposerModel(key: key, files: files)
        await first.load()
        let draft = OpeningDraft(workspace, files: files)
        await draft.restore()
        draft.text = ComposerText("Only for the first")
        let folder = try #require(files.url("probe", in: key)).deletingLastPathComponent()
        let blocked = folder.appending(path: "draft.json")
        try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
        await draft.move(to: first)
        await draft.settled()
        #expect(draft.text.copied == "Only for the first")
        try FileManager.default.removeItem(at: blocked)
        let next = OpeningDraft(workspace, files: files)
        await next.restore()
        let other = ComposerModel(key: ChatCacheKey(workspace: workspace, chatID: "second"), files: files)
        await other.load()
        await next.move(to: other)
        #expect(other.text.isBlank)
        #expect(next.text.copied == "Only for the first")
        await next.move(to: first)
        #expect(first.text.copied == "Only for the first")
        #expect(try await files.opening(workspace) == nil)
    }

    @Test func aWordTypedDuringAPasteIsOnDiskWhenTheChatOpens() async throws {
        let files = GRDBChatCache.inMemory().attachments
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "first")
        let composer = ComposerModel(key: key, files: files, pause: .seconds(60))
        await composer.load()
        let draft = OpeningDraft(workspace, files: files)
        await draft.restore()
        draft.text = ComposerText("Last")
        draft.paste(String(repeating: "a", count: 4_000))
        draft.didWritePaste = { [weak draft] in draft?.text = ComposerText("Last word") }
        await draft.move(to: composer)
        #expect(composer.text.copied == "Last word")
        let saved = try #require(try await files.draft(key))
        #expect(saved.text.copied == "Last word")
        #expect(saved.items.count == 1)
        #expect(try await files.opening(workspace) == nil)
    }

    @Test func theFirstSendCannotNameARefusedOrAlreadyNamedChat() async throws {
        #expect(try await first("Must not win", example: "named") == nil)
        #expect(try await first("Never accepted", example: "refused") == nil)
    }

    @Test func theIndexAndTheSavedPageIdentifyTheSameTwoMessages() async throws {
        let server = FixtureTransport()
        await server.useListExample("mine")
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: server, cache: GRDBChatCache.inMemory(),
                                       isPersonal: false, now: Date.init)
        let workspace = owner.workspace(FixtureTransport.writableID)
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-1")
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: key))
        await store.open()
        let model = SessionModel(store: store, scope: scope)
        try #require(model.row?.isShared == true)
        let sheet = SessionOwnMessages(model: model)
        let prompts = try await scope.workspaces.sentMessages(key).map(SessionOwnMessage.init)
        #expect(prompts.count == 205)
        #expect(prompts.first { $0.id == "note-203" }?.text.count == 200)
        let indexed = try await sheet.visible(sheet.mine(prompts))
        #expect(indexed.map(\.id) == ["note-0", "note-203"])
        let held = await sheet.mine(SessionOwnMessage.held(in: model.page))
        #expect(held.map(\.id) == indexed.map(\.id))
        #expect(indexed.last?.label.hasSuffix("before the next release") == true)
        #expect(held.map(\.label) == indexed.map(\.label))
    }

    @Test func theListRedrawsWhenOnlyOneOfTwoDraftsChanges() {
        let drafts = UnsentDrafts(), workspace = owner.workspace("w")
        let a = ChatCacheKey(workspace: workspace, chatID: "a"), b = ChatCacheKey(workspace: workspace, chatID: "b")
        drafts.keep("Words", files: false, for: a)
        drafts.keep("", files: true, for: b)
        let changed = Mutex(false)
        let before = withObservationTracking { drafts.chatIDs(in: "w") } onChange: { changed.withLock { $0 = true } }
        #expect(before == ["a", "b"])
        drafts.keep("", files: false, for: b)
        #expect(changed.withLock { $0 })
        #expect(drafts.chatIDs(in: "w") == ["a"])
        let pill = ComposerText([.pill(ComposerPill(kind: .file, value: "notes.md"))])
        drafts.keep(pill.copied, files: false, for: b)
        #expect(drafts.chatIDs(in: "w") == ["a", "b"])
    }
}
