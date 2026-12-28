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

    @Test func theFirstSendCannotNameARefusedOrAlreadyNamedChat() async throws {
        #expect(try await first("Must not win", example: "named") == nil)
        #expect(try await first("Never accepted", example: "refused") == nil)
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
