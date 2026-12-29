import Foundation
import Testing
@testable import ZerosCore

struct SharedInboxTests {
    private let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private var shared: URL { root.appending(path: "Share", directoryHint: .isDirectory) }
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private let person = ChatCacheKey.Account(environment: "alpha", accountID: "person")

    private func inbox() -> SharedInbox { SharedInbox(directory: shared) }
    private func files() -> AttachmentFiles { AttachmentFiles(directory: root.appending(path: "Composer")) }
    private func clean() { try? FileManager.default.removeItem(at: root) }

    private func key(_ chat: String, workspace: String = "Workspace", organization: String = "Org",
                     account: String = "person") -> ChatCacheKey {
        ChatCacheKey(environment: "alpha", accountID: account, organizationID: organization, workspaceID: workspace,
                     chatID: chat)
    }

    private func chat(_ key: ChatCacheKey, title: String? = nil) -> SharedChat {
        SharedChat(key: key, title: title ?? key.chatID, repository: "zeros", workspace: "iOS native redesign",
                   usedAt: start)
    }

    /// Shares one text file into a chat, as the extension does: its own folder first, then the inbox.
    @discardableResult
    private func share(_ id: String, into chat: ChatCacheKey, bytes: Data = Data("hello".utf8),
                       after seconds: Double = 0, to inbox: SharedInbox) async throws -> SharedMessage {
        let folder = root.appending(path: "extension-" + id, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try bytes.write(to: folder.appending(path: "att-" + id))
        let item = ComposerItem(id: "att-" + id, kind: .file, name: "a.txt", detail: "5 bytes", mimeType: "text/plain",
                                size: bytes.count, file: "att-" + id, state: .waiting)
        let message = SharedMessage(id: id, chat: chat, text: "look", items: [item],
                                    sharedAt: start.addingTimeInterval(seconds))
        try await inbox.add(message, from: folder)
        #expect(!FileManager.default.fileExists(atPath: folder.path))
        return message
    }

    private func everything() -> [String] {
        (FileManager.default.enumerator(atPath: shared.path)?.allObjects as? [String]) ?? []
    }

    // MARK: Your last chats

    @Test func theChatYouUsedLastStandsFirstAndOnce() async throws {
        defer { clean() }
        let inbox = inbox()
        #expect(await inbox.chats().isEmpty)
        for name in ["a", "b", "c"] { try await inbox.use(chat(key(name))) }
        try await inbox.use(chat(key("a", workspace: "WORKSPACE"), title: "Renamed"))
        // The extension is another process: it only knows what lies there.
        #expect(await self.inbox().chats().map(\.title) == ["Renamed", "c", "b"])
    }

    @Test func onlyTheLastFiftyChatsAreKept() async throws {
        defer { clean() }
        let inbox = inbox()
        for number in 1...52 { try await inbox.use(chat(key("chat-\(number)"))) }
        let chats = await inbox.chats()
        #expect(chats.count == SharedInbox.mostChats)
        #expect(chats.first?.title == "chat-52")
        #expect(chats.last?.title == "chat-3")
    }

    @Test func anotherAccountsChatsAreGoneWithTheFirstOfYours() async throws {
        defer { clean() }
        let inbox = inbox()
        try await inbox.use(chat(key("theirs", account: "other")))
        try await inbox.use(chat(key("mine")))
        #expect(await inbox.chats().map(\.title) == ["mine"])
    }

    // MARK: What you share

    @Test func aSharedFileReachesItsChatAndStaysUntilTheMessageIsQueued() async throws {
        defer { clean() }
        let inbox = inbox(), files = files(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        let bytes = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 >> 5) })
        let message = try await share("one", into: chat, bytes: bytes, to: inbox)

        #expect(try await self.inbox().messages(of: person) == [message])
        let draft = try await inbox.draft(of: message, in: files)
        #expect(draft.text.string == "look")
        #expect(draft.items == message.items)
        #expect(try await files.open("att-one", in: chat).read(at: 2_999_990, count: 10) == bytes.suffix(10))

        // Closed before the message stood in the queue: the next launch finds it again, under the same id.
        #expect(try await self.inbox().messages(of: person).map(\.id) == ["one"])
        _ = try await inbox.draft(of: message, in: files)
        try await inbox.remove(message)
        #expect(try await inbox.messages(of: person).isEmpty)
        #expect(everything().sorted() == ["Inbox", "chats.json"])
        #expect(try await files.open("att-one", in: chat).size == bytes.count)
    }

    @Test func messagesComeInTheOrderYouSharedThem() async throws {
        defer { clean() }
        let inbox = inbox(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        for (id, seconds) in [("late", 20.0), ("early", 0), ("middle", 10)] {
            try await share(id, into: chat, after: seconds, to: inbox)
        }
        #expect(try await inbox.messages(of: person).map(\.id) == ["early", "middle", "late"])
    }

    @Test func aFileThatIsMissingOrTooLargeSaysSoAndTheRestGoes() async throws {
        defer { clean() }
        let inbox = inbox(), files = files(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        let message = try await share("one", into: chat, to: inbox)
        let folder = shared.appending(path: "Inbox/one")
        try FileManager.default.removeItem(at: folder.appending(path: "att-one"))
        #expect(try await inbox.draft(of: message, in: files).items.map(\.state) == [.notFound])
        // A file with a hole for its content takes no room.
        try Data().write(to: folder.appending(path: "att-one"))
        let long = try FileHandle(forWritingTo: folder.appending(path: "att-one"))
        try long.truncate(atOffset: UInt64(AttachmentPolicy.maxBytes) + 1)
        try long.close()
        #expect(try await inbox.draft(of: message, in: files).items.map(\.state) == [.tooLarge])
    }

    @Test func aFolderThatIsNoMessageIsErased() async throws {
        defer { clean() }
        let inbox = inbox(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        try await share("one", into: chat, to: inbox)
        let odd = shared.appending(path: "Inbox/odd")
        try FileManager.default.createDirectory(at: odd, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: odd.appending(path: SharedInbox.messageName))
        #expect(try await inbox.messages(of: person).map(\.id) == ["one"])
        #expect(!FileManager.default.fileExists(atPath: odd.path))
    }

    // MARK: Access

    @Test func signingOutLeavesNothingAndNothingComesBack() async throws {
        defer { clean() }
        let inbox = inbox(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        try await share("one", into: chat, to: inbox)
        try await inbox.purge(person)
        #expect(await inbox.chats().isEmpty)
        #expect(try await inbox.messages(of: person).isEmpty)
        await #expect(throws: ChatCacheError.accountPurged) { try await inbox.use(self.chat(chat)) }
        // The share sheet was still open.
        await #expect(throws: SharedInboxError.chatGone) { try await share("two", into: chat, to: self.inbox()) }
        #expect(try await inbox.messages(of: person).isEmpty)
        await inbox.activate(person)
        try await inbox.use(self.chat(chat))
        #expect(await inbox.chats().count == 1)
    }

    @Test func anotherAccountNeverGetsWhatYouShared() async throws {
        defer { clean() }
        let inbox = inbox(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        try await share("one", into: chat, to: inbox)
        let other = ChatCacheKey.Account(environment: "alpha", accountID: "other")
        #expect(try await inbox.messages(of: other).isEmpty)
        #expect(everything().allSatisfy { !$0.contains("one") })
    }

    @Test func aWorkspaceWhoseAccessEndedIsGoneInAnyLetterCase() async throws {
        defer { clean() }
        let inbox = inbox()
        let gone = key("gone", workspace: "Left"), kept = key("kept")
        for chat in [gone, kept] { try await inbox.use(self.chat(chat)) }
        try await share("one", into: gone, to: inbox)
        try await share("two", into: kept, to: inbox)
        let workspace = key("", workspace: "LEFT", organization: "ORG").workspace
        try await inbox.purge(workspace)
        #expect(await inbox.chats().map(\.title) == ["kept"])
        #expect(try await inbox.messages(of: person).map(\.id) == ["two"])
        await #expect(throws: ChatCacheError.workspacePurged) { try await inbox.use(self.chat(gone)) }
        await inbox.activate(workspace)
        try await inbox.use(self.chat(gone))
        #expect(await inbox.chats().count == 2)
    }

    @Test func anOrganizationYouLeftIsGone() async throws {
        defer { clean() }
        let inbox = inbox()
        let left = key("left", organization: "Old"), kept = key("kept")
        for chat in [left, kept] { try await inbox.use(self.chat(chat)) }
        try await share("one", into: left, to: inbox)
        try await inbox.purgeOrganizations(of: person, keeping: ["org"])
        #expect(await inbox.chats().map(\.title) == ["kept"])
        #expect(try await inbox.messages(of: person).isEmpty)
    }

    // MARK: Apple's share sheet

    /// Writes down what iOS is told to forget.
    private final class Suggestions: ShareSuggesting, @unchecked Sendable {
        private let lock = NSLock()
        private var list: [String] = []
        var forgotten: [String] { lock.withLock { list } }

        func forget(_ workspace: ChatCacheKey.Workspace) { lock.withLock { list.append(workspace.workspaceID) } }
        func forgetAll() { lock.withLock { list.append("all") } }
    }

    /// Through the saved data that a sign-out, a session that ended elsewhere and a lost access all erase.
    @Test func whatYouLoseAlsoLeavesApplesShareSheet() async throws {
        defer { clean() }
        let suggestions = Suggestions()
        let inbox = SharedInbox(directory: shared, suggestions: suggestions)
        let cache = GRDBChatCache.inMemory(shared: inbox)
        for (name, organization) in [("a", "Org"), ("b", "Org"), ("c", "Other"), ("d", "Other")] {
            try await inbox.use(chat(key("chat", workspace: name, organization: organization)))
        }
        try await cache.purge(key("chat", workspace: "A").workspace)
        #expect(suggestions.forgotten == ["a"])
        try await cache.purgeOrganizations(of: person, keeping: ["org"])
        #expect(suggestions.forgotten.dropFirst().sorted() == ["c", "d"])
        #expect(await inbox.chats().map(\.key.workspace.workspaceID) == ["b"])
        try await cache.purge(person)
        #expect(suggestions.forgotten.last == "all")
    }
}
