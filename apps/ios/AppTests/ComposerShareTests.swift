import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct ComposerShareTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func chat(_ title: String, workspace: String = "iOS native redesign") -> SharedChat {
        SharedChat(key: ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                     workspaceID: workspace, chatID: title),
                   title: title, repository: "zeros", workspace: workspace, usedAt: now)
    }

    private func item(_ id: String, _ state: ComposerItem.State = .waiting) -> ComposerItem {
        ComposerItem(id: id, kind: .photo, name: id + ".png", detail: "1 MB", mimeType: "image/png", size: 1, file: id,
                     state: state)
    }

    @Test func theChatYouUsedLastIsChosen() {
        let share = ComposerShare(chats: [chat("Working rows"), chat("Bottom bar")])
        #expect(share.chosen == share.chats[0].id)
        #expect(ComposerShare(chats: []).chosen == nil)
    }

    @Test func theChatYouTappedInTheShareSheetIsChosen() {
        let chats = [chat("Working rows"), chat("Bottom bar")]
        #expect(ComposerShare(chats: chats, asked: chats[1].id).chosen == chats[1].id)
    }

    @Test func aChatThatIsGoneIsNeverReplacedByAnother() {
        let chats = [chat("Working rows"), chat("Bottom bar")]
        let share = ComposerShare(chats: chats, asked: "org/left/chat")
        share.add(words: "look")
        #expect(share.chosen == nil && !share.canSend && share.message(at: now) == nil)
        share.chosen = chats[1].id
        #expect(share.canSend)
        share.offer([chats[0]])
        #expect(share.chosen == nil && !share.canSend)
    }

    @Test func searchFindsAChatByItsNameOrItsWorkspace() {
        let chats = [chat("Working rows"), chat("Bottom bar"), chat("Notes", workspace: "Release")]
        let share = ComposerShare(chats: chats)
        #expect(share.found(" ") == share.chats)
        #expect(share.found("BOTTOM").map(\.title) == ["Bottom bar"])
        #expect(share.found("relea").map(\.title) == ["Notes"])
        #expect(share.found("nothing").isEmpty)
    }

    @Test func sendWaitsForAFileThatIsStillRead() {
        let share = ComposerShare(chats: [chat("Working rows")])
        #expect(!share.canSend)
        share.add(item("a", .preparing))
        share.add(words: "look")
        #expect(!share.canSend)
        #expect(share.update(item("a")))
        #expect(share.canSend)
        share.remove("a")
        #expect(!share.update(item("a")) && share.items.isEmpty)
    }

    @Test func whatCantGoStaysBehind() {
        let share = ComposerShare(chats: [chat("Working rows")])
        share.add(item("zip", .notAllowed))
        #expect(!share.canSend)
        share.add(item("photo"))
        #expect(share.message(at: now)?.items.map(\.id) == ["photo"])
    }

    @Test func aMessageHasTheChatYourWordsAndTheLink() throws {
        let share = ComposerShare(chats: [chat("Working rows"), chat("Bottom bar")])
        share.chosen = share.chats[1].id
        share.text = "read this"
        share.add(words: "https://example.com/loaders\n")
        share.add(words: " ")
        let message = try #require(share.message(at: now))
        #expect(message.text == "read this\nhttps://example.com/loaders")
        #expect(message.chat.chatID == "Bottom bar" && message.id == share.id && message.sharedAt == now)
    }
}

extension ComposerShareTests {
    @Test func sameChatIDInAnotherAccountNeedsAnotherSelection() {
        let previous = chat("Notes")
        let share = ComposerShare(chats: [previous])
        share.add(words: "for this account")
        let other = ChatCacheKey(environment: "other", accountID: "person", organizationID: "org",
                                 workspaceID: previous.workspace, chatID: "Notes")
        let replacement = SharedChat(key: other, title: previous.title, repository: previous.repository,
                                     workspace: previous.workspace, usedAt: now)
        #expect(previous.id == replacement.id)
        share.offer([replacement])
        #expect(share.chosen == nil && !share.canSend && share.message(at: now) == nil)
    }

    @Test func aLinkStillLoadingHoldsSendAndPrivateAddressesAreOmitted() {
        let share = ComposerShare(chats: [chat("Notes")])
        share.reading += 1
        share.add(words: "notes")
        #expect(!share.canSend)
        share.add(words: "https://example.com/file?sig=example")
        share.reading -= 1
        #expect(share.message(at: now)?.text == "notes")
    }

    @Test func twoSharesSurviveRelaunchWithTheirFilesAndNeverUseTheHomeDraft() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let inbox = SharedInbox(directory: folder.appending(path: "Share"))
        let cache = GRDBChatCache.inMemory(shared: inbox)
        let server = FixtureTransport(shareUploads: true)
        await server.scenario("many")
        func launch() async throws -> AppDependencies {
            let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                      cache: cache, now: Date.init, uuid: UUID.init)
            await app.session.open()
            let scope = try #require(app.session.scope)
            await scope.newWorkspace.settled()
            await scope.newWorkspace.projects.refresh(in: scope)
            await scope.newWorkspace.projects.agents.waitForLoad()
            await scope.newWorkspace.projects.waitForAccess()
            return app
        }
        let app = try await launch()
        let scope = try #require(app.session.scope)
        let home = scope.newWorkspace
        let project = try #require(home.projects.rows?.first { $0.name == "Mobile" })
        for source in project.repositories { await scope.workspaces.starts.load(project.startScope(source), pulls: false) }
        home.text = "private draft"
        let draft = PromptAttachment(id: "home", name: "home.md", content: .text("unsent"))
        home.restore([draft])
        await scope.publishShareOptions()
        let sheet = SharedInbox(directory: folder.appending(path: "Share"))
        let options = try #require(await sheet.options())
        let index = try JSONEncoder().encode(options)
        #expect(!String(decoding: index, as: UTF8.self).contains("private draft"))
        var requests: [SharedSession] = []
        for words in ["first", "second"] {
            let share = ComposerShare(chats: [chat("Notes")], options: options)
            share.newSession = true
            share.projectID = project.id
            let source = try #require(share.project?.sources.last)
            share.starts[source.id] = source.start.choosing("release/2.0")
            share.text = words
            let id = "att-" + words, intake = folder.appending(path: words)
            try FileManager.default.createDirectory(at: intake, withIntermediateDirectories: true)
            try Data(words.utf8).write(to: intake.appending(path: id))
            share.add(.init(id: id, kind: .file, name: words + ".txt", detail: "", mimeType: "text/plain",
                            size: words.utf8.count, file: id, state: .waiting))
            share.add(item("blocked", .notAllowed))
            let request = try #require(share.session(at: now))
            #expect(share.message(at: now) == nil && request.items.map(\.id) == [id])
            #expect(request.intent.request?.repositories?.map(\.baseBranch) == ["main", "develop", "release/2.0"])
            #expect(share.session(at: now) == request)
            try await sheet.add(request, from: intake)
            requests.append(request)
        }
        #expect(await server.startAttempts.isEmpty)
        let organization = scope.organization
        scope.organization = { nil }
        await scope.receiveSharedStarts()
        #expect(home.starts.isEmpty && scope.shareOptions == nil)
        scope.organization = organization
        await server.scenario("changed")
        await scope.receiveSharedStarts()
        #expect(home.starts.isEmpty)
        #expect(await server.startAttempts.isEmpty)
        await home.settled()
        scope.invalidate()
        await server.scenario("many")
        // Stop between the private save and the App Group removal.
        let next = try await launch()
        let receiver = try #require(next.session.scope)
        for request in requests {
            let source = try #require(request.starts.last)
            await receiver.workspaces.starts.load(source.scope, pulls: false)
            let pending = try #require(receiver.newWorkspace.receive(request, project: project, in: receiver))
            #expect(pending.receipt.intent == request.intent && pending.messages.map(\.id) == [request.promptID])
        }
        await receiver.newWorkspace.settled()
        #expect(!receiver.newWorkspace.storageProblem)
        receiver.invalidate()
        let reopened = try await launch()
        let resumed = try #require(reopened.session.scope)
        let starts = resumed.newWorkspace.starts
        #expect(starts.count == 2)
        for request in requests {
            let saved = try #require(starts.first { $0.id == request.id })
            #expect(saved.messages.map(\.id) == [request.promptID])
            #expect(saved.messages.first?.text == request.text && saved.messages.first?.sharedFiles == request.items)
            let file = try #require(request.items.first)
            let bytes = try await cache.attachments.newSessionFile(file.id, account: resumed.key.account,
                                                                  organizationID: resumed.key.organizationID)
            #expect(bytes == Data(request.text.utf8))
        }
        await resumed.receiveSharedStarts()
        await resumed.receiveSharedStarts()
        #expect(try await inbox.pending(resumed.key.account, organizationID: resumed.key.organizationID).isEmpty)
        for start in starts {
            await start.flight?.value
            let request = try #require(requests.first { $0.id == start.id })
            #expect(start.receipt.intent == request.intent)
            #expect(start.progress.sharedIssue == nil)
            #expect(start.progress.submitted && start.progress.firstID == request.promptID)
            let chat = try #require(start.opened)
            #expect(chat.chatID == request.chatID)
            let sender = try #require(resumed.chats.store(for: chat)?.sender)
            for _ in 0..<100 {
                await sender.posting?.value
                await sender.refreshDelivered()
                await sender.drain()
                if sender.queue.entries.isEmpty { break }
                try await Task.sleep(for: .milliseconds(30))
            }
            await sender.posting?.value
            let result = try await server.prompts(chat, query: .init(chatId: chat.chatID, after: "0", includePayload: .omitted))
            #expect(result.items.map(\.receipt.userMessageId) == [request.promptID])
        }
        let attempts = await server.startAttempts
        #expect(attempts.count == 2)
        for request in requests {
            #expect(attempts.filter { $0.1 == request.id && $0.0 == request.intent.request }.count == 1)
        }
        #expect(await server.sentAttachments.flatMap { $0 }.sorted() == ["first.txt", "second.txt"])
        #expect(resumed.newWorkspace.text == "private draft" && resumed.newWorkspace.attachments.first?.ready == draft)
        withExtendedLifetime((app, next, reopened)) {}
    }
}

extension ComposerShareTests {
    @Test func afterCreateAMissingModelKeepsTheSameChatAndPromptUntilRetry() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let inbox = SharedInbox(directory: folder.appending(path: "Share"))
        let cache = GRDBChatCache.inMemory(shared: inbox)
        let server = FixtureTransport()
        await server.scenario("noModels")
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let home = scope.newWorkspace
        await home.settled()
        await home.projects.refresh(in: scope)
        await home.projects.agents.waitForLoad()
        await scope.publishShareOptions()
        let share = ComposerShare(chats: [], options: await inbox.options())
        share.newSession = true
        share.text = "review this"
        let session = try #require(share.session(at: now))
        let intake = folder.appending(path: "intake")
        try FileManager.default.createDirectory(at: intake, withIntermediateDirectories: true)
        try await inbox.add(session, from: intake)
        scope.startsActive = false
        await scope.receiveSharedStarts()
        #expect(home.starts.isEmpty)
        scope.startsActive = true
        await scope.receiveSharedStarts()
        let item = try #require(home.starts.first)
        await item.flight?.value
        #expect(item.opened == nil && item.receipt.correctionWorkspaceID != nil)
        #expect(item.messages.map(\.id) == [session.promptID])
        #expect(await server.sentAttachments.isEmpty)
        await server.scenario("accepted")
        item.retry(in: scope)
        await item.flight?.value
        let chat = try #require(item.opened)
        #expect(chat.chatID == session.chatID)
        await scope.chats.store(for: chat)?.sender.posting?.value
        let attempts = await server.startAttempts
        #expect(attempts.count == 1 && attempts.first?.1 == session.id && attempts.first?.0 == session.intent.request)
        let result = try await server.prompts(chat, query: .init(chatId: chat.chatID, after: "0", includePayload: .omitted))
        #expect(result.items.map(\.receipt.userMessageId) == [session.promptID])
        withExtendedLifetime(app) {}
    }
}

extension ComposerShareTests {
    @Test func evictionKeepsTheTextAndFileUntilAnotherChatIsExplicitlyChosen() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let inbox = SharedInbox(directory: folder.appending(path: "Share"))
        let first = chat("Before", workspace: "a"), other = chat("After", workspace: "b")
        try await inbox.use(other)
        try await inbox.use(first)
        let share = ComposerShare(chats: await inbox.chats())
        share.text = "only after choosing"
        share.add(item("file"))
        let draft = try #require(share.message(at: now))
        let intake = folder.appending(path: "input")
        try FileManager.default.createDirectory(at: intake, withIntermediateDirectories: true)
        try Data([1]).write(to: intake.appending(path: "file"))
        try await inbox.purge(first.key.workspace)
        await #expect(throws: SharedInboxError.chatGone) { try await inbox.add(draft, from: intake) }
        await share.recover(from: inbox, after: .chatGone)
        #expect(!share.unavailable && share.chosen == nil && !share.canSend)
        #expect(share.chats == [other] && share.text == draft.text && share.items == draft.items)
        share.chosen = other.id
        let next = try #require(share.message(at: now))
        try await inbox.add(next, from: intake)
        #expect(try await inbox.messages(of: other.key.workspace.account) == [next])
    }

    @Test(arguments: ["noDefault", "missingAtSubmit", "changeBranch", "lostEffort", "lostFast", "disconnected",
                      "stoppedDuringAllocation"])
    func coldShareThroughTheFirstDelivery(_ scenario: String) async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let inbox = SharedInbox(directory: folder.appending(path: "Share"))
        let cache = GRDBChatCache.inMemory(shared: inbox)
        let server = FixtureTransport(shareUploads: true)
        await server.scenario(scenario == "disconnected" ? "accepted" : scenario)
        func launch() async throws -> AppDependencies {
            let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                      cache: cache, now: Date.init, uuid: UUID.init)
            await app.session.open()
            let scope = try #require(app.session.scope)
            await scope.newWorkspace.settled()
            return app
        }
        let app = try await launch()
        let old = try #require(app.session.scope)
        old.newWorkspace.text = "separate words"
        await old.newWorkspace.projects.refresh(in: old)
        await old.newWorkspace.projects.agents.waitForLoad()
        await old.workspaces.load()
        if let key = old.workspaces.agentSource { await old.workspaces.loadAgentOptions(key, again: true) }
        let source = try #require(old.newWorkspace.selections.first)
        await old.workspaces.starts.load(source.scope, pulls: false)
        await old.publishShareOptions()
        await old.newWorkspace.settled()
        old.invalidate()
        let home = try await launch()
        let idle = try #require(home.session.scope)
        await idle.publishShareOptions()
        #expect(await inbox.options() != nil)
        await idle.receiveSharedStarts()
        let options = try #require(await inbox.options())
        let sheet = ComposerShare(chats: [], options: options)
        sheet.newSession = true
        sheet.text = "send exactly once"
        if scenario == "noDefault" {
            #expect(source.defaultBranch == nil)
            sheet.starts[source.scope] = source.start.choosing("release/2.0")
        }
        if scenario == "disconnected" { sheet.pick(.agent("codex")) }
        if scenario == "lostEffort" { sheet.pick(.effort("high")) }
        if scenario == "lostFast" { sheet.pick(.fast(true)) }
        let intake = folder.appending(path: "input")
        try FileManager.default.createDirectory(at: intake, withIntermediateDirectories: true)
        try Data([1]).write(to: intake.appending(path: "file"))
        sheet.add(item("file"))
        let request = try #require(sheet.session(at: now))
        if scenario == "lostEffort" { #expect(request.choice.effort == "high") }
        if scenario == "lostFast" { #expect(request.choice.speed == .fast) }
        idle.invalidate()
        try await inbox.add(request, from: intake)
        await server.scenario(scenario == "changeBranch" ? "missingAtSubmit" : scenario)
        let reopened = try await launch()
        let scope = try #require(reopened.session.scope)
        scope.chats.connectivity(online: false)
        await scope.receiveSharedStarts()
        #expect(await server.startAttempts.isEmpty)
        scope.chats.connectivity(online: true)
        await scope.receiveSharedStarts(refresh: true)
        #expect(try await inbox.pending(scope.key.account, organizationID: scope.key.organizationID).isEmpty)
        let start = try #require(scope.newWorkspace.starts.first)
        await start.flight?.value
        if scenario == "stoppedDuringAllocation" {
            let chat = try #require(start.destination)
            #expect(start.progress.end == .parked)
            let row = SessionQueuedMessage(pending: try #require(start.messages.first), editable: true)
            #expect(row.attachments == ["file.png"] && !row.canChange && row.canDelete)
            start.words = ComposerText("Later")
            await scope.newWorkspace.settled()
            scope.invalidate()
            let cold = try await launch()
            let receiver = try #require(cold.session.scope)
            let saved = try #require(receiver.newWorkspace.starts.first)
            #expect(saved.receipt.intent == request.intent && saved.messages.map(\.id) == [request.promptID])
            saved.keepAsDraft(in: receiver)
            await saved.flight?.value
            #expect(saved.opened == chat)
            let draft = try #require(try await cache.attachments.draft(chat))
            #expect(draft.text.string == "send exactly once\n\nLater" && draft.items == request.items)
            #expect(try await cache.sendQueue(chat).entries.isEmpty)
            #expect(await server.startAttempts.count == 1)
            #expect(await server.sentAttachments.isEmpty)
            #expect(receiver.newWorkspace.text == "separate words")
            withExtendedLifetime((app, home, reopened, cold)) {}
            return
        }
        var receiver = scope, current = start
        var restored: AppDependencies?
        if scenario != "noDefault" {
            #expect(start.opened == nil && start.messages.first?.sharedFiles == request.items)
            #expect(start.receipt.choice == request.choice)
            #expect(await server.sentAttachments.isEmpty)
            if scenario == "missingAtSubmit" || scenario == "changeBranch" {
                #expect(start.progress.refusal != nil)
                await scope.newWorkspace.settled()
                scope.invalidate()
                restored = try await launch()
                receiver = try #require(restored?.session.scope)
                current = try #require(receiver.newWorkspace.starts.first)
            } else if scenario == "disconnected" {
                #expect(await server.startAttempts.isEmpty)
                #expect(start.progress.sharedIssue == .model)
            } else {
                #expect(start.receipt.correctionWorkspaceID != nil)
            }
            await server.scenario(scenario == "lostFast" ? "fastRestored" : "accepted")
            if scenario == "changeBranch" {
                let pick = source.start.choosing("develop")
                current = try #require(receiver.newWorkspace.resendShared(current, from: pick, in: receiver))
                #expect(current.id != request.id && current.request.baseBranch == "develop")
            } else { current.retry(in: receiver) }
            await current.flight?.value
        }
        let chat = try #require(current.opened)
        #expect(chat.chatID == request.chatID)
        if scenario != "changeBranch" { #expect(current.receipt.intent == request.intent) }
        let sender = try #require(receiver.chats.store(for: chat)?.sender)
        for _ in 0..<100 {
            await sender.posting?.value
            await sender.refreshDelivered()
            await sender.drain()
            if sender.queue.entries.isEmpty { break }
            try await Task.sleep(for: .milliseconds(30))
        }
        await sender.posting?.value
        let attempts = await server.startAttempts
        #expect(attempts.count == (scenario == "missingAtSubmit" || scenario == "changeBranch" ? 2 : 1))
        #expect(attempts.first?.0 == request.intent.request && attempts.first?.1 == request.id)
        #expect(attempts.last?.0 == current.request && attempts.last?.1 == current.id)
        let result = try await server.prompts(chat, query: .init(chatId: chat.chatID, after: "0", includePayload: .omitted))
        #expect(result.items.map(\.receipt.userMessageId) == [request.promptID])
        #expect(await server.sentAttachments.flatMap { $0 } == ["file.png"])
        #expect(receiver.newWorkspace.text == "separate words")
        withExtendedLifetime((app, home, reopened, restored)) {}
    }
}

extension ComposerShareTests {
    @Test func oldLegacyBodyCannotCarryThePromptToAnotherProject() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = GRDBChatCache.inMemory(shared: SharedInbox(directory: folder))
        let server = FixtureTransport()
        await server.scenario("wrongShareProject")
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        let home = scope.newWorkspace
        await home.settled()
        let key = NewSessionStart.Scope(organizationID: scope.key.organizationID,
                                        projectID: "77777777-0000-4000-8000-000000000001", repository: "example/docs")
        var intent = CloudCreateIntent()
        let body = CloudWorkspaceCreateRequest(organizationId: key.organizationID, repository: key.repository, baseBranch: "main")
        let id = intent.key(for: body) { UUID().uuidString }
        var receipt = NewSessionProjectReceipt(intent, project: nil, branch: "main", agentName: "Claude",
            choice: AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: ""))
        receipt.starts = [.init(start: .init(scope: key, selected: "main"), defaultBranch: "main")]
        let message = PendingMessage(id: UUID().uuidString, text: "only the original", attachments: [])
        let saved = NewSessionSnapshot(text: "", attachments: [], waiting: [message], receipt: id, attempt: receipt,
            progress: .init(chatID: UUID().uuidString, since: now, shared: true, submitted: true))
        home.restoreSession(.init(text: "", attachments: [], starts: [saved], sharedReceipts: [id]))
        let item = try #require(home.starts.first)
        item.check(in: scope)
        await item.flight?.value
        #expect(item.progress.created?.projectId == "77777777-0000-4000-8000-000000000002")
        #expect(item.opened == nil && item.messages == [message] && item.receipt.intent == intent)
        #expect(await server.sentAttachments.isEmpty)
        scope.invalidate()
        withExtendedLifetime(app) {}
    }
}
