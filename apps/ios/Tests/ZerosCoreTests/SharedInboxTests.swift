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

    @Test func removedFilesCannotTravelWithAnAcceptedMessage() async throws {
        defer { clean() }
        let inbox = inbox(), chat = key("chat")
        try await inbox.use(self.chat(chat))
        let folder = root.appending(path: "intake")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("removed".utf8).write(to: folder.appending(path: "att-removed"))
        let message = SharedMessage(id: "one", chat: chat, text: "look", items: [], sharedAt: start)
        try await inbox.add(message, from: folder)
        #expect(try await inbox.messages(of: person) == [message])
        #expect(!everything().contains("Inbox/one/att-removed"))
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

extension SharedInboxTests {
    private var org: String { "22222222-2222-4222-8222-222222222222" }

    private func options(_ account: ChatCacheKey.Account, model: String = "gpt-5.5") throws -> SharedSessionOptions {
        let project = "77777777-0000-4000-8000-000000000002"
        let rows = ["example/docs", "example/app"].map { name -> SharedSessionOptions.Source in
            let scope = NewSessionStart.Scope(organizationID: org, projectID: project, repository: name, repositoryID: name)
            return .init(start: .init(scope: scope, selected: "release"), defaultBranch: "main", branches: ["main", "release"])
        }
        let options = CloudAgentOptions(workspaceId: "private", agents: [
            .init(id: "codex", name: "Codex", available: true, defaultModel: model,
                  models: [.init(id: model, label: model, effortLevels: ["high"], defaultEffort: "high", supportsFast: nil)],
                  usage: .init(provider: "private", windows: []))
        ], permissionModes: [], defaultPermissionMode: "private")
        return .init(account: account, organizationID: org, projects: [.init(id: project, name: "Example", sources: rows)],
                     selected: project, options: options, preferred: nil)
    }

    private func request(_ options: SharedSessionOptions) throws -> SharedSession {
        let project = try #require(options.projects.first)
        let choice = try #require(options.preferred)
        let file = ComposerItem(id: "att-file", kind: .file, name: "notes.pdf", detail: "", mimeType: "application/pdf",
                                size: 4, file: "att-file", state: .waiting)
        return try #require(SharedSession(id: UUID().uuidString, chatID: UUID().uuidString, promptID: UUID().uuidString,
            options: options, project: project, starts: project.sources.map(\.start), choice: choice,
            text: "  review  ", items: [file], sharedAt: start))
    }

    private func intake() throws -> URL {
        let folder = root.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("file".utf8).write(to: folder.appending(path: "att-file"))
        try Data("other".utf8).write(to: folder.appending(path: "removed"))
        return folder
    }

    @Test func sessionsPreserveTheExactBodyFilesAndOwnerBesideOldChats() async throws {
        defer { clean() }
        let app = inbox(), sheet = inbox(), value = try options(person)
        try await app.use(chat(key("old", organization: org)))
        let old = try await share("old", into: key("old", organization: org), to: sheet)
        try await app.publish(value)
        let published = try #require(await sheet.options())
        let index = try JSONEncoder().encode(published)
        #expect(!String(decoding: index, as: UTF8.self).contains("private"))
        let session = try request(published)
        try await sheet.add(session, from: intake())
        #expect(try await inbox().pending(person, organizationID: org) == [session])
        #expect(try await inbox().pending(person, organizationID: "other").isEmpty)
        #expect(try await inbox().pending(.init(environment: "other", accountID: person.accountID), organizationID: org).isEmpty)
        #expect(try await app.messages(of: person) == [old])
        #expect(session.intent.request?.repositories?.map(\.baseBranch) == ["release", "release"])
        #expect(!everything().contains { $0.hasSuffix("/removed") })
        let source = try await app.file(session.items[0], sessionID: session.id)
        let files = files()
        try await files.saveSharedFile(source, id: "att-file", account: person, organizationID: org)
        try await app.remove(session)
        let destination = key(session.chatID, organization: org)
        try await files.stageSharedFile(session.items[0], in: destination)
        #expect(try await files.open("att-file", in: destination).read(at: 0, count: 4) == Data("file".utf8))
        #expect(try await app.messages(of: person) == [old])
    }

    @Test func staleChoicesAndASheetStillOpenAtSignOutCannotWrite() async throws {
        defer { clean() }
        let app = inbox(), sheet = inbox(), value = try options(person), session = try request(value)
        try await app.publish(options(person, model: "gpt-5.4"))
        await #expect(throws: SharedInboxError.unavailable) { try await sheet.add(session, from: intake()) }
        try await app.publish(options(.init(environment: "other", accountID: person.accountID)))
        await #expect(throws: SharedInboxError.unavailable) { try await sheet.add(session, from: intake()) }
        try await app.publish(value)
        try await sheet.add(session, from: intake())
        try await app.purgeOrganizations(of: person, keeping: [])
        #expect(await sheet.options() == nil)
        #expect(try await app.pending(person, organizationID: org).isEmpty)
        try await app.purgeOrganizations(of: person, keeping: [org])
        try await app.publish(value)
        try await sheet.add(session, from: intake())
        try await app.purge(person)
        #expect(await sheet.options() == nil)
        #expect(try await app.pending(person, organizationID: org).isEmpty)
        await #expect(throws: SharedInboxError.unavailable) { try await sheet.add(session, from: intake()) }
        await #expect(throws: SharedInboxError.unavailable) { try await app.publish(value) }
    }

    @Test func addressesWithCredentialsOrSignedQueriesNeverReachTheInbox() {
        #expect(SharedInbox.safeWords("see https://example.com/project"))
        #expect(!SharedInbox.safeWords("file:///local/document"))
        #expect(!SharedInbox.safeWords("https://name:example@example.com"))
        #expect(!SharedInbox.safeWords("see https://example.com/document?signature=example"))
    }
}

extension SharedInboxTests {
    @Test func readOnlyRevokesBothDestinationsWithoutDiscardingAcceptedWork() async throws {
        defer { clean() }
        let app = inbox(), sheet = inbox(), value = try options(person)
        let key = key("chat", organization: org)
        try await app.use(chat(key))
        try await app.publish(value)
        let accepted = try request(value)
        try await sheet.add(accepted, from: intake())
        try await app.restrictSharing(to: [], of: person)
        #expect(await sheet.chats().isEmpty)
        #expect(await sheet.options() == nil)
        await #expect(throws: SharedInboxError.unavailable) { try await app.publish(value) }
        await #expect(throws: SharedInboxError.unavailable) { try await sheet.add(request(value), from: intake()) }
        #expect(try await app.pending(person, organizationID: org) == [accepted])
    }

    @Test func concurrentRevocationAndDeliveryNeverLeaveAPostSignOutRequest() async throws {
        defer { clean() }
        let app = inbox(), sheet = inbox(), value = try options(person)
        try await app.publish(value)
        let message = try request(value), folder = try intake()
        async let delivery: Void? = try? sheet.add(message, from: folder)
        try await app.purge(person)
        _ = await delivery
        #expect(await sheet.options() == nil)
        #expect(try await app.pending(person, organizationID: org).isEmpty)
    }

    @Test func preSessionQueueIsReadableWithoutAProjectIndex() async throws {
        defer { clean() }
        let folder = shared.appending(path: "Inbox/old")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let old = """
        {"id":"old","text":"hello","items":[],"sharedAt":0,"chat":{"chatID":"chat","workspace":{
        "organizationID":"Org","workspaceID":"Workspace","account":{"environment":"alpha","accountID":"person"}}}}
        """
        try Data(old.utf8).write(to: folder.appending(path: "message.json"))
        let messages = try await inbox().messages(of: person)
        #expect(messages.map(\.id) == ["old"] && messages.first?.chat == key("chat"))
    }
}

extension SharedInboxTests {
    @Test func privateLinksCannotEnterWordsOrCachedBranches() async throws {
        defer { clean() }
        let address = "https://example.com/view?session_key=opaque"
        #expect(!SharedInbox.safeWords(address))
        #expect(!SharedInbox.safeWords("https://example.com/#sessionKey=opaque"))
        #expect(!SharedInbox.safeWords("https://example.com/view?session%5Fkey=opaque"))
        #expect(SharedInbox.safeWords("https://example.com/view?page=2#section"))
        let value = try options(person)
        let scope = try #require(value.projects.first?.sources.first?.id)
        let bad = NewSessionStart(scope: scope, selected: address).merging(into: address)
        let source = SharedSessionOptions.Source(start: bad, defaultBranch: address, branches: [address, "main"])
        let project = SharedSessionOptions.Project(id: try #require(scope.projectID), name: "Docs", sources: [source])
        let index = SharedSessionOptions(account: person, organizationID: org, projects: [project], selected: project.id,
                                         options: value.models, preferred: value.preferred)
        try await inbox().publish(index)
        let bytes = try Data(contentsOf: shared.appending(path: "options.json"))
        #expect(!String(decoding: bytes, as: UTF8.self).contains("opaque"))
        let read = try #require(await inbox().options()?.projects.first?.sources.first)
        #expect(read.defaultBranch == nil && read.start.branch == nil && read.start.destination == nil)
        #expect(read.branches == ["main"])
    }

    @Test func legacyRepositoryWithProjectPinsThatProjectInThePost() throws {
        let value = try options(person)
        let source = try #require(value.projects.first?.sources.first)
        let project = SharedSessionOptions.Project(id: source.id.repository, name: "Docs", sources: [source], legacy: true)
        let index = SharedSessionOptions(account: person, organizationID: org, projects: [project], selected: project.id,
                                         options: value.models, preferred: value.preferred)
        let queued = try request(index)
        #expect(queued.intent.request?.projectId == source.id.projectID)
        let body = try #require(queued.intent.body)
        let post = try JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: body)
        #expect(post.projectId == source.id.projectID)
    }

    @Test func cachedChoiceKeepsExplicitCapabilitiesWhenTheMenuChanges() throws {
        let value = try options(person)
        var pick = try #require(value.preferred)
        pick.effort = "medium"
        pick.speed = .fast
        let index = SharedSessionOptions(account: person, organizationID: org, projects: value.projects,
                                         selected: value.selected, options: value.models, preferred: pick)
        #expect(index.preferred == pick)
        let project = try #require(index.projects.first)
        #expect(!index.permits(project, starts: project.sources.map(\.start), choice: pick))
    }
}

extension SharedInboxTests {
    // Use only generated placeholders. Assert on flags so diagnostics never include a protected value.
    private var protectedSample: String {
        ["z0", "d_", String(repeating: "x", count: 43)].joined()
    }

    @Test func protectedBranchChoicesStayOffDiskAlongsideOrdinaryBranches() async throws {
        defer { clean() }
        let sample = protectedSample
        let control = try options(person)
        let scope = try #require(control.projects.first?.sources.first?.id)
        let reproduced = scope.accepts(sample) && ProviderText.withoutSecrets(sample) != sample
        #expect(reproduced)
        let pick = NewSessionStart(scope: scope, selected: sample).merging(into: sample).rejected(sample)
        let source = SharedSessionOptions.Source(start: pick, defaultBranch: sample, branches: ["main", sample, "next"])
        let project = SharedSessionOptions.Project(id: try #require(scope.projectID), name: "Docs", sources: [source])
        let index = SharedSessionOptions(account: person, organizationID: org, projects: [project], selected: project.id,
                                         options: control.models, preferred: control.preferred)
        try await inbox().publish(index)
        let bytes = try Data(contentsOf: shared.appending(path: "options.json"))
        let cleanDisk = bytes.range(of: Data(sample.utf8)) == nil
        #expect(cleanDisk)
        let loaded = await inbox().options()?.projects.first?.sources.first
        let retained = loaded?.branches == ["main", "next"] && loaded?.defaultBranch == nil &&
            loaded?.start.branch == nil && loaded?.start.destination == nil && loaded?.start.missingBranch == nil
        #expect(retained)
    }

    @Test func protectedDisplayChoicesAreRefusedOnPublishAndRemovedOnRead() async throws {
        defer { clean() }
        let app = inbox(), sheet = inbox(), control = try options(person)
        let url = shared.appending(path: "options.json")
        let original = String(decoding: try JSONEncoder().encode(control), as: UTF8.self)
        for name in ["Example", "Codex", "gpt-5.5", "high", "example", "release", "main"] {
            let encoded = name == "Codex" ? "%7A" + String(protectedSample.dropFirst()) : protectedSample
            let text = original.replacingOccurrences(of: name, with: String(encoded))
            let changed = text != original
            try #require(changed)
            let data = Data(text.utf8)
            let value = try JSONDecoder().decode(SharedSessionOptions.self, from: data)
            try await app.publish(control)
            var refused = false
            do { try await app.publish(value) } catch SharedInboxError.unavailable { refused = true }
            let removed = !FileManager.default.fileExists(atPath: url.path)
            #expect(refused && removed)
            try data.write(to: url)
            let hidden = await sheet.options() == nil
            let purged = !FileManager.default.fileExists(atPath: url.path)
            #expect(hidden && purged)
        }
        try await app.publish(control)
        let restored = await sheet.options() == control
        #expect(restored)
    }

    @Test func protectedChatLabelsAreOmittedWithoutReplacingOtherRecipients() async throws {
        defer { clean() }
        let app = inbox()
        // Independent labels must not combine into an authorization header.
        let other = SharedChat(key: key("other"), title: "Basic", repository: "docs",
                               workspace: "Documentation", usedAt: start)
        try await app.use(other)
        for index in 0..<3 {
            let row = SharedChat(key: key("target"), title: index == 0 ? protectedSample : "Notes",
                                 repository: index == 1 ? protectedSample : "docs",
                                 workspace: index == 2 ? protectedSample : "Draft", usedAt: start)
            try await app.use(row)
            let path = shared.appending(path: "chats.json")
            let kept = try Data(contentsOf: path).range(of: Data(protectedSample.utf8)) == nil
            #expect(kept)
            try JSONEncoder().encode([row, other]).write(to: path)
            let safe = await inbox().chats() == [other]
            let cleaned = try Data(contentsOf: path).range(of: Data(protectedSample.utf8)) == nil
            #expect(safe && cleaned)
        }
    }
}
