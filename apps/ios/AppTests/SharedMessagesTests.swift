import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What another app shared, once Zeros opens: it goes to its chat once, or it waits where you see it.
@MainActor struct SharedMessagesTests {
    private let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
    private let folder = URL.temporaryDirectory.appending(path: "shared-messages-" + UUID().uuidString)
    private let inbox: SharedInbox
    private let transport = FixtureTransport()
    private let scope: OrganizationStores
    private var key: ChatCacheKey { ChatCacheKey(workspace: owner.workspace(FixtureTransport.writableID), chatID: "chat-5") }

    init() {
        inbox = SharedInbox(directory: folder.appending(path: "Share"))
        scope = OrganizationStores(key: owner, generation: UUID(), transport: transport, cache: GRDBChatCache.inMemory(shared: inbox),
                                   isPersonal: false, now: Date.init)
    }

    private func shared(_ chat: ChatCacheKey) -> SharedChat {
        SharedChat(key: chat, title: "Servers", repository: "zeros", workspace: "iOS", usedAt: .now)
    }

    /// Shares words, and a file when it has a name, as the extension does.
    private func share(_ text: String, file: String? = nil) async throws {
        try await inbox.use(shared(key))
        let id = UUID().uuidString, brought = folder.appending(path: "brought-" + id)
        try FileManager.default.createDirectory(at: brought, withIntermediateDirectories: true)
        let items = file.map {
            [ComposerItem(id: "att", kind: .file, name: $0, detail: "4 bytes", mimeType: "text/plain", size: 4, file: "att", state: .waiting)]
        } ?? []
        try await inbox.add(SharedMessage(id: id, chat: key, text: text, items: items, sharedAt: .now), from: brought)
    }

    private func left() async throws -> Int { try await inbox.messages(of: owner.account).count }

    private func until(_ what: Comment, _ happened: () async throws -> Bool) async throws {
        for _ in 0..<500 where !(try await happened()) { try await Task.sleep(for: .milliseconds(10)) }
        #expect(try await happened(), what)
    }

    /// The stand-in for the server refuses to list a chat that got no message yet.
    private func arrived() async -> Int {
        (try? await transport.prompts(key, query: .init(chatId: key.chatID, after: "0", includePayload: .omitted)))?.items.count ?? 0
    }

    @Test func theMessageGoesOnceEvenWhenAskedTwice() async throws {
        try await share("look at this")
        async let first: Void = scope.shared?.send() ?? ()
        async let second: Void = scope.shared?.send() ?? ()
        _ = await (first, second)
        try await until("it is gone from the shared folder") { try await left() == 0 }
        try await until("it arrived") { await arrived() == 1 }
        await scope.shared?.send()
        #expect(await arrived() == 1)
        // What you were writing there is untouched.
        #expect(scope.chats.store(for: key)?.composer.isEmpty == true)
    }

    @Test func twoGoOneAfterTheOther() async throws {
        try await share("one")
        try await share("two")
        await scope.shared?.send()
        try await until("both left the shared folder") { try await left() == 0 }
        #expect(scope.chats.store(for: key)?.composer.isEmpty == true)
    }

    @Test func withoutAConnectionItWaits() async throws {
        try await share("later")
        scope.chats.connectivity(online: false)
        await scope.shared?.send()
        #expect(try await left() == 1)
        scope.chats.connectivity(online: true)
        await scope.shared?.send()
        try await until("it goes once there is one") { try await left() == 0 }
    }

    /// Its file is gone and there are no words, so nothing can go: the tile in the chat's field says so.
    @Test func whatCantGoWaitsInTheChat() async throws {
        let field = try #require(scope.chats.store(for: key)?.composer)
        await field.load()
        field.text = ComposerText("mine")
        try await share("", file: "notes.txt")
        await scope.shared?.send()
        try await until("it left the shared folder") { try await left() == 0 }
        #expect(field.items.map(\.name) == ["notes.txt"] && field.items.first?.state == .notFound)
        #expect(field.text == ComposerText("mine"))
        #expect(await arrived() == 0)
    }

    @Test func whatYouLostAccessToIsErased() async throws {
        try await share("secret")
        await scope.workspaces.openWorkspace(key.workspace)
        scope.apply(.removed(workspaceId: key.workspace.workspaceID.lowercased()), visibleChat: nil)
        await scope.accessSettled()
        #expect(try await left() == 0)
        #expect(await inbox.chats().isEmpty)
        await scope.shared?.use(shared(key))
        #expect(await inbox.chats().isEmpty)
    }
}
