import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Confirmed loss of access erases what the phone saved for it; refusals, lost sockets and failed reads do not.
@MainActor
struct AccessTests {
    private static let owner = OrganizationKey(account: FixtureTransport.account,
                                               organizationID: "22222222-2222-4222-8222-222222222222")
    private static let workspace = owner.workspace("44444444-4444-4444-8444-444444444444")
    private static let other = owner.workspace("66666666-6666-4666-8666-666666666666")
    private static let chat = ChatCacheKey(workspace: workspace, chatID: "chat-1")
    private static let late = ChatCacheKey(workspace: workspace, chatID: "chat-2")
    private static let elsewhere = ChatCacheKey(workspace: other, chatID: "chat-1")

    private func queue(_ id: String) throws -> ChatSendQueue {
        let request = CloudPromptRequest(chatId: "chat-1", userMessageId: id, agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        var queue = ChatSendQueue()
        queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "hello", createdAt: Date(timeIntervalSince1970: 1)))
        return queue
    }

    /// A scope that has read the workspace, opened one chat and saved a queued message in two workspaces.
    private func opened(_ transport: AccessScript, cache: GRDBChatCache) async throws -> (OrganizationStores, ChatStore) {
        let scope = OrganizationStores(key: Self.owner, generation: UUID(), transport: transport, cache: cache,
                                       isPersonal: false, now: { Date(timeIntervalSince1970: 0) })
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(Self.workspace)
        let store = try #require(scope.chats.store(for: Self.chat))
        await store.open()
        try #require(store.transcript.value?.read.snapshot != nil)
        try await cache.save(queue("00000000-0000-4000-8000-000000000001"), for: Self.chat)
        try await cache.save(queue("00000000-0000-4000-8000-000000000002"), for: Self.elsewhere)
        return (scope, store)
    }

    @Test func aMissingChatLosesOnlyItsTranscriptEvenIfAnOlderListStillNamesIt() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, store) = try await opened(transport, cache: cache)
        let other = try #require(scope.chats.store(for: Self.late))
        await other.open()
        await store.composer.load()
        store.composer.insert(ComposerText("Keep this draft"))
        let base = try await cache.read(Self.chat)
        let snapshot = try #require(base.snapshot)

        await transport.failHistory(CloudRefusal(status: 404, code: "chat_not_found"))
        await store.open()
        await scope.workspaces.loadSessions(in: Self.workspace, fresh: true)
        await scope.accessSettled()
        await scope.workspaces.savesSettled()
        await store.composer.settled()

        #expect(!scope.authorizes(.chat(Self.chat)))
        #expect(store.transcript.value?.read.snapshot?.messageCount == nil)
        #expect(scope.chats.existing(Self.chat) == nil)
        #expect(try await cache.read(Self.chat).snapshot == nil)
        #expect(try await cache.commit(snapshot, replacing: base) == .invalidated)
        let saved = await SavedCopy(journal: cache, owner: Self.owner).sessions(Self.workspace.workspaceID)
        #expect(saved?.chats.contains { $0.id == Self.chat.chatID } == false)
        #expect(saved?.chatDeletions.contains(Self.chat.chatID) == true)
        let drafts = try await cache.attachments.drafts(of: Self.owner.account)
        let recovered = drafts.filter { $0.key.workspace == Self.workspace && $0.key != Self.chat }
        #expect(recovered.count == 1)
        #expect(recovered.values.first?.text == ComposerText("hello\n\nKeep this draft"))
        #expect(try await cache.sendQueue(Self.chat).isEmpty)
        #expect(try await !cache.sendQueue(Self.elsewhere).isEmpty)
        #expect(scope.authorizes(.chat(Self.late)))
        #expect(other.transcript.value != nil)
        #expect(try await cache.read(Self.late).snapshot != nil)
    }

    private static let writable = owner.workspace(FixtureTransport.writableID)
    private static let writing = ChatCacheKey(workspace: writable, chatID: "chat-1")

    private func launch(_ server: AccessScript, _ cache: GRDBChatCache) async -> OrganizationStores {
        let scope = OrganizationStores(key: Self.owner, generation: UUID(), transport: server, cache: cache,
                                       isPersonal: false, now: Date.init)
        // Home resumes queues before you open any workspace.
        await scope.chats.restoreDrafts()
        await scope.chats.resumeSaved()
        await scope.workspaces.load()
        await scope.workspaces.openWorkspace(Self.writable)
        return scope
    }

    @Test func aDeletionAddsWaitingMessagesAndTheFieldToTheNewChatInOrder() async throws {
        let cache = GRDBChatCache.inMemory(), server = AccessScript()
        let scope = await launch(server, cache)
        let new = try #require(scope.workspaces.startSession(in: Self.writable))
        let field = try #require(scope.chats.store(for: new)).composer
        await field.load()
        field.insert(ComposerText("Already here"))

        scope.chats.setLive([Self.writable.workspaceID: [Self.writing.chatID: .working]], workspaceID: { $0 })
        let old = try #require(scope.chats.store(for: Self.writing))
        let path = ".context/attachments/notes/notes.md"
        let file = PromptAttachment(id: "notes", name: "notes.md", content: .reference(
            path: path, absolutePath: "/w/" + path, mimeType: "text/markdown", size: 4, kind: .file))
        try await old.sender.send("First", attachments: [file], options: SendOptions())
        await old.sender.posting?.value
        try await old.sender.send("Second", options: SendOptions())
        await old.sender.posting?.value
        try #require(old.sender.queue.entries.map(\.state) == [.waiting, .waiting])
        await old.composer.load()
        let pill = ComposerPill(kind: .file, value: "App/ActivityLead.swift")
        old.composer.insert(ComposerText([.words("Check "), .pill(pill)]))
        try await cache.attachments.write(Data("data".utf8), as: "local", in: Self.writing)
        let item = ComposerItem(id: "local", kind: .file, name: "local.txt", detail: "4 bytes",
                                mimeType: "text/plain", size: 4, file: "local", state: .failed)
        try #require(old.composer.hold(item))

        // Neither field has to finish saving before the deletion arrives.
        await server.omit(Self.writing.chatID, deleted: true)
        await scope.workspaces.loadSessions(in: Self.writable, fresh: true)
        await scope.accessSettled()
        await old.composer.settled()
        await field.settled()
        let expected = ComposerText([.words("Already here\n\nFirst\n\nSecond\n\nCheck "), .pill(pill)])
        #expect(field.text == expected)
        #expect(field.items.map(\.name) == ["notes.md", "local.txt"])
        #expect(try await cache.sendQueue(Self.writing).isEmpty)
        #expect(try await cache.attachments.draft(Self.writing) == nil)
        #expect(try await cache.attachments.draft(new)?.text == expected)
        #expect(await server.posted.isEmpty)
        let copy = try await cache.attachments.open("local", in: new)
        #expect(try copy.read(at: 0, count: 4) == Data("data".utf8))
    }

    @Test(arguments: [true, false])
    func deletionKeepsTheFrozenSendAndTheRestOfTheFieldOnce(editing: Bool) async throws {
        let cache = GRDBChatCache.inMemory(), server = AccessScript()
        let scope = await launch(server, cache)
        let old = try #require(scope.chats.store(for: Self.writing))
        await old.sender.load()
        await old.composer.load()
        let model = SessionModel(store: old, scope: scope)
        let photo = ComposerItem(id: "photo", kind: .photo, name: "photo.png", detail: "4 bytes",
                                 mimeType: "image/png", size: 4, file: "photo", state: .uploading(sent: 2))
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: photo.id, in: Self.writing)
        if editing {
            old.composer.text = ComposerText("Set aside")
            model.edit(.sent(id: "original"), text: "Revised")
        }
        old.composer.show(ComposerText("Revised"), [photo])
        model.send()
        try #require(old.composer.isLeaving)
        old.composer.text = ComposerText("Revised later")
        try #require(old.composer.hold(ComposerItem(id: "other", kind: .file, name: "other.txt", detail: "4 bytes",
                                                    mimeType: "text/plain", size: 4, file: "other", state: .waiting)))
        try await cache.attachments.write(Data([5, 6, 7, 8]), as: "other", in: Self.writing)
        await old.composer.settled()
        await server.omit(Self.writing.chatID, deleted: true)
        await scope.workspaces.loadSessions(in: Self.writable, fresh: true)
        await scope.accessSettled()
        let new = try #require(scope.workspaces.startSession(in: Self.writable))
        let draft = try #require(try await cache.attachments.draft(new))
        #expect(draft.text.copied == (editing ? "Revised\n\nSet aside later" : "Revised later"))
        #expect(draft.items.map(\.id) == ["photo", "other"])
        #expect(try await cache.sendQueue(Self.writing).isEmpty)
        #expect(await server.posted.isEmpty)
    }

    @Test func deletionKeepsTheEditInItsQueuePositionAndTheDraftAfterIt() async throws {
        let cache = GRDBChatCache.inMemory(), server = AccessScript()
        let scope = await launch(server, cache)
        scope.chats.setLive([Self.writable.workspaceID: [Self.writing.chatID: .working]], workspaceID: { $0 })
        let old = try #require(scope.chats.store(for: Self.writing))
        for words in ["First", "Original", "Third"] {
            try await old.sender.send(words, options: SendOptions())
            await old.sender.posting?.value
        }
        await old.composer.load()
        old.composer.insert(ComposerText("Set aside"))
        let middle = try #require(old.sender.queue.entries.first { $0.text == "Original" })
        let request = try #require(old.sender.edit(middle.id))
        await old.composer.beginEditing(request)
        old.composer.text = ComposerText("Revised")
        let photo = ComposerItem(id: "edit", kind: .photo, name: "edit.png", detail: "4 bytes",
                                 mimeType: "image/png", size: 4, file: "edit", state: .failed)
        let bytes = Data([0x89, 0x50, 0x4e, 0x47])
        try await cache.attachments.write(bytes, as: photo.id, in: Self.writing)
        try #require(old.composer.hold(photo))

        await server.omit(Self.writing.chatID, deleted: true)
        await scope.workspaces.loadSessions(in: Self.writable, fresh: true)
        await scope.accessSettled()
        let new = try #require(scope.workspaces.startSession(in: Self.writable))
        let draft = try #require(try await cache.attachments.draft(new))
        #expect(draft.text == ComposerText("First\n\nRevised\n\nThird\n\nSet aside"))
        #expect(draft.items.map(\.name) == [photo.name])
        #expect(await server.posted.isEmpty)
        #expect(try await cache.sendQueue(Self.writing).isEmpty)
        let copy = try await cache.attachments.open(photo.id, in: new)
        #expect(try copy.read(at: 0, count: bytes.count) == bytes)
    }

    @Test func aPhotoAloneCanBeFoundInNewChatAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory(), server = AccessScript()
        let photo = ComposerItem(id: "photo", kind: .photo, name: "photo.png", detail: "4 bytes",
                                 mimeType: "image/png", size: 4, file: "photo", state: .failed)
        let bytes = Data([0x89, 0x50, 0x4e, 0x47])
        try await cache.attachments.write(bytes, as: photo.id, in: Self.writing)
        try await cache.attachments.save(ComposerDraft(items: [photo], changedAt: .now), for: Self.writing)
        let first = await launch(server, cache)
        await server.omit(Self.writing.chatID, deleted: true)
        await first.workspaces.loadSessions(in: Self.writable, fresh: true)
        await first.accessSettled()
        await first.workspaces.savesSettled()
        first.invalidate()

        let next = await launch(server, cache)
        let new = try #require(next.workspaces.startSession(in: Self.writable))
        #expect(new != Self.writing)
        let field = try #require(next.chats.store(for: new)).composer
        await field.load()
        #expect(field.text.isBlank)
        #expect(field.items.map(\.name) == [photo.name])
        #expect(try await cache.attachments.draft(Self.writing) == nil)
        #expect(await server.posted.isEmpty)
        let copy = try await cache.attachments.open(photo.id, in: new)
        #expect(try copy.read(at: 0, count: bytes.count) == bytes)
    }

    @Test func aSavedDeletionPreventsAutomaticDeliveryBeforeTheWorkspaceOpens() async throws {
        let cache = GRDBChatCache.inMemory(), server = AccessScript()
        await server.omit(Self.writing.chatID, deleted: true)
        let first = await launch(server, cache)
        await first.accessSettled()
        await first.workspaces.savesSettled()
        first.invalidate()
        // An older app left a waiting message under the deleted ID.
        try await cache.save(queue("00000000-0000-4000-8000-000000000003"), for: Self.writing)
        let next = await launch(server, cache)
        await next.accessSettled()
        #expect(await server.posted.isEmpty)
        let new = try #require(next.workspaces.startSession(in: Self.writable))
        let field = try #require(next.chats.store(for: new)).composer
        await field.load()
        #expect(field.text == ComposerText("hello"))
        #expect(try await cache.sendQueue(Self.writing).isEmpty)
        #expect(try await cache.sendQueue(new).isEmpty)
        await next.chats.resumeSaved()
        #expect(await server.posted.isEmpty)
        #expect(field.text == ComposerText("hello"))
    }

    @Test func aListedDeletionWinsOverAnUnfinishedRead() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, _) = try await opened(transport, cache: cache)
        let store = try #require(scope.chats.store(for: Self.late))
        await transport.holdNextRange()
        let reading = Task { await store.open() }
        await transport.waitForHeldRange()
        await transport.omit(Self.late.chatID, deleted: true)
        await scope.workspaces.loadSessions(in: Self.workspace, fresh: true)
        await scope.accessSettled()
        await transport.releaseRange()
        await reading.value
        #expect(store.transcript.value?.read.snapshot?.messageCount == nil)
        #expect(scope.chats.existing(Self.late) == nil)
        #expect(try await cache.read(Self.late).snapshot == nil)
        #expect(try await cache.read(Self.chat).snapshot != nil)
    }

    @Test func aShortListAndFailedReadsAreNotProofOfDeletion() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, store) = try await opened(transport, cache: cache)
        for failure: any Error in [CloudReadFailure.transient, URLError(.notConnectedToInternet), URLError(.timedOut),
                                   CloudRefusal(status: 404, code: "not_found"), CloudRefusal(status: 503, code: "chat_not_found")] {
            await transport.failHistory(failure)
            await store.open()
            #expect(store.transcript.missed)
            #expect(store.transcript.value != nil)
        }
        await transport.omit(Self.chat.chatID, deleted: false)
        await scope.workspaces.loadSessions(in: Self.workspace, fresh: true)
        await scope.accessSettled()
        #expect(scope.authorizes(.chat(Self.chat)))
        #expect(try await cache.read(Self.chat).snapshot != nil)
    }

    @Test func removalErasesTheWorkspacesTranscriptsAndQueuedMessages() async throws {
        let cache = GRDBChatCache.inMemory()
        let (scope, store) = try await opened(AccessScript(), cache: cache)
        #expect(Set(try await cache.chatsWithSends(Self.owner.account)) == [Self.chat, Self.elsewhere])

        scope.apply(.removed(workspaceId: Self.workspace.workspaceID.lowercased()), visibleChat: store)
        await scope.accessSettled()

        #expect(!scope.authorizes(.workspace(Self.workspace)) && !scope.authorizes(.chat(Self.chat)))
        #expect(store.transcript.value == nil)
        #expect(try await cache.chatsWithSends(Self.owner.account) == [Self.elsewhere])
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.read(Self.chat) }
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.sendQueue(Self.chat) }
        #expect(try await !cache.sendQueue(Self.elsewhere).isEmpty)
    }

    @Test func aLateAnswerCannotWriteARemovedWorkspaceBack() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, _) = try await opened(transport, cache: cache)
        let store = try #require(scope.chats.store(for: Self.late))
        await transport.holdNextRange()
        let reading = Task { await store.open() }
        await transport.waitForHeldRange()

        scope.apply(.removed(workspaceId: Self.workspace.workspaceID), visibleChat: nil)
        await scope.accessSettled()
        await transport.releaseRange()
        await reading.value
        #expect(store.transcript.value == nil)

        // Access confirmed again: the chat starts empty, with nothing the late answer carried.
        try await cache.activate(Self.workspace)
        #expect(try await cache.read(Self.late).snapshot == nil)
        #expect(try await cache.read(Self.chat).snapshot == nil)
    }

    @Test func refusalsLostSocketsAndFailedReadsKeepSavedData() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, store) = try await opened(transport, cache: cache)
        // A subscription refused (not admitted now, or over the stream's limit) only stops proving: no removal arrives.
        scope.apply(.live([:]), visibleChat: store)
        scope.apply(.coverageChanged, visibleChat: store)
        await transport.failLists()
        await scope.workspaces.load()
        await scope.accessSettled()
        #expect(scope.authorizes(.chat(Self.chat)))
        #expect(Set(try await cache.chatsWithSends(Self.owner.account)) == [Self.chat, Self.elsewhere])
        #expect(try await cache.read(Self.chat).snapshot != nil)
    }

    @Test func onlyAListReadSentAfterTheRemovalRestoresAccess() async throws {
        let cache = GRDBChatCache.inMemory()
        let transport = AccessScript()
        let (scope, _) = try await opened(transport, cache: cache)
        await transport.holdNextList()
        let stale = Task { await scope.workspaces.load() }
        await transport.waitForHeldList()
        scope.apply(.removed(workspaceId: Self.workspace.workspaceID), visibleChat: nil)
        await transport.releaseList()
        await stale.value
        await scope.accessSettled()
        #expect(scope.workspaces.isRevoked(Self.workspace.workspaceID))
        #expect(!scope.workspaces.documents.contains { $0.id == Self.workspace.workspaceID })
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.read(Self.chat) }

        // Added back: the next list names it, and its saved data reopens empty before the row shows.
        await scope.workspaces.load()
        #expect(!scope.workspaces.isRevoked(Self.workspace.workspaceID))
        #expect(scope.workspaces.documents.contains { $0.id == Self.workspace.workspaceID })
        #expect(try await cache.read(Self.chat).snapshot == nil)
        try await cache.save(queue("00000000-0000-4000-8000-000000000003"), for: Self.chat)
        await scope.workspaces.openWorkspace(Self.workspace)
        let store = try #require(scope.chats.store(for: Self.chat))
        await store.open()
        #expect(store.transcript.value?.read.snapshot != nil)
    }

    @Test func leavingAnOrganizationErasesItsSavedDataBeforeQueuesResume() async throws {
        let cache = GRDBChatCache.inMemory()
        let left = ChatCacheKey(workspace: .init(account: FixtureTransport.account,
                                                 organizationID: "99999999-9999-4999-8999-999999999999",
                                                 workspaceID: "44444444-4444-4444-8444-444444444444"), chatID: "chat-1")
        try await cache.save(queue("00000000-0000-4000-8000-000000000004"), for: left)
        try await cache.save(queue("00000000-0000-4000-8000-000000000005"), for: Self.chat)
        let app = AppDependencies(transport: FixtureTransport(), credentials: { FixtureTransport.account }, cache: cache,
                                  now: { Date(timeIntervalSince1970: 0) }, uuid: UUID.init)
        await app.session.open()
        #expect(app.session.scope != nil)
        #expect(try await cache.chatsWithSends(FixtureTransport.account) == [Self.chat])
    }
}

/// What a test says the account stream proves, per workspace.
@MainActor final class ScriptedCoverage: StreamCoverage {
    var state: AccountStreamCoverage
    init(_ state: AccountStreamCoverage) { self.state = state }
    func coverage(of workspaceID: String) -> AccountStreamCoverage { state }
}

/// The fixture account, with list and transcript reads a test can hold or fail.
private actor AccessScript: ShellTransport {
    private let fixture = FixtureTransport()
    private var holdingRange = false, holdingList = false, failing = false
    private var heldRange: CheckedContinuation<Void, Never>?, heldList: CheckedContinuation<Void, Never>?
    private var rangeStarted: CheckedContinuation<Void, Never>?, listStarted: CheckedContinuation<Void, Never>?

    func holdNextRange() { holdingRange = true }
    func waitForHeldRange() async { if heldRange == nil { await withCheckedContinuation { rangeStarted = $0 } } }
    func releaseRange() { heldRange?.resume(); heldRange = nil }
    func holdNextList() { holdingList = true }
    func waitForHeldList() async { if heldList == nil { await withCheckedContinuation { listStarted = $0 } } }
    func releaseList() { heldList?.resume(); heldList = nil }
    private var historyError: (any Error)?
    private var omitted: (id: String, deleted: Bool)?
    func failHistory(_ error: any Error) { historyError = error }
    func omit(_ id: String, deleted: Bool) { omitted = (id, deleted) }
    func failLists() { failing = true }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        if holdingRange {
            holdingRange = false
            await withCheckedContinuation {
                heldRange = $0
                rangeStarted?.resume()
                rangeStarted = nil
            }
        }
        return try await fixture.range(key, request: request)
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        if failing { throw CloudReadFailure.transient }
        if holdingList {
            holdingList = false
            await withCheckedContinuation {
                heldList = $0
                listStarted?.resume()
                listStarted = nil
            }
        }
        return try await fixture.workspaces(owner, query: query)
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        if let historyError { throw historyError }
        return try await fixture.since(key, revision: revision)
    }
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await fixture.detail(key) }
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing { try await fixture.repositories(owner) }
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse { try await fixture.identity(for: account) }
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        let reply = try await fixture.sessions(workspace)
        guard let omitted else { return reply }
        let chats = reply.result.chats.filter { $0.id != omitted.id }
        let rows = try JSONSerialization.jsonObject(with: JSONEncoder().encode(chats))
        let result: [String: Any] = ["chats": rows, "chatDeletions": omitted.deleted ? [omitted.id] : []]
        return try JSONDecoder().decode(CloudHistoryReply<CloudChatListResult>.self,
                                        from: JSONSerialization.data(withJSONObject: ["result": result]))
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse {
        try await fixture.prompts(key, query: query)
    }
    private(set) var posted: [ChatCacheKey] = []
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        posted.append(key)
        return .refused(omitted?.id == key.chatID && omitted?.deleted == true ? "conversation_deleted" : "unexpected_send")
    }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
}
