import Foundation
import Observation
import PhotosUI
import SwiftUI
import Testing
import UIKit
import ZerosCore
@testable import Zeros

@MainActor
struct WorkspaceStartTests {
    private let cache = GRDBChatCache.inMemory()
    private let server = FixtureTransport()

    private func launch(_ transport: (any ShellTransport)? = nil) async throws -> OrganizationStores {
        let app = AppDependencies(transport: transport ?? server, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        scope.organization = { [identity = app.session.identity] in identity.value?.organizations.first }
        await scope.newWorkspace.settled()
        await scope.workspaces.loadRepositories()
        guard case .listing(let listing) = scope.workspaces.repositories.value,
              let row = listing.repositories?.first else { throw ShellError.missingFixture }
        scope.newWorkspace.choose(row)
        return scope
    }

    @Test func elapsedClockAndMoreSpecificReasons() {
        let since = Date()
        var progress = WorkspaceProgress(chatID: "chat", since: since)
        #expect(progress.reason(at: since + 89) == "Creating the workspace…")
        #expect(progress.reason(at: since + 90) == "It takes longer than usual…")
        #expect(progress.reason(at: since + 3599) == "It takes longer than usual…")
        progress.phase = .preparing
        #expect(progress.reason(at: since + 90) == "Preparing the Cloud Computer…")
        progress.phase = .offline
        #expect(progress.reason(at: since + 90) == "Waiting for connection")
        progress.phase = .uncertain
        #expect(progress.reason(at: since + 90) == "Not sure if it was made")
    }

    @Test func onlyPositiveCountsHaveWords() {
        for count in [nil, -1, 0] { #expect(StartNotice(chatID: "chat", unreadable: count).line == nil) }
        #expect(StartNotice(chatID: "chat", unreadable: 1).line == "Skipped 1 submodule it can’t read")
        #expect(StartNotice(chatID: "chat", unreadable: 2).line == "Skipped 2 submodules it can’t read")
    }

    @Test func offlineStartsOwnTheirMessagesFilesAndDraftsThroughTwoRestores() async throws {
        let replies = CreationReplies(server)
        let first = try await launch(replies)
        first.chats.connectivity(online: false)
        let home = first.newWorkspace
        home.text = "one"
        let a = try #require(home.begin(in: first, sending: true))
        a.words = ComposerText("next")
        a.enqueue()
        a.words = ComposerText("draft a")
        let file = PromptAttachment(id: "later", name: "later.md", content: .text("later"))
        a.attachments = [.init(id: file.id, name: file.name, state: .ready(file))]
        home.text = "two"
        let b = try #require(home.begin(in: first, sending: true))
        b.words = ComposerText("draft b")
        home.text = "at home"
        #expect(a.id != b.id && a.progress.chatID != b.progress.chatID)
        let ids = a.messages.map(\.id)
        let groups = first.workspaces.groups(now: Date(), starts: home.starts)
        #expect(groups.flatMap(\.rows).map(\.id).prefix(2).elementsEqual([b.id, a.id]))
        await home.settled()
        first.invalidate()
        for _ in 0..<2 {
            let cold = try await launch(replies)
            cold.chats.connectivity(online: false)
            cold.resumeStarts()
            let item = try #require(cold.newWorkspace.starts.last)
            #expect(item.progress.phase == .offline && item.progress.chatID == a.progress.chatID)
            #expect(item.receipt.intent == a.receipt.intent && item.messages.map(\.id) == ids)
            #expect(item.composedText == "draft a" && item.attachments.first?.ready == file)
            #expect(cold.newWorkspace.text == "at home" && cold.newWorkspace.starts.first?.composedText == "draft b")
            await cold.newWorkspace.settled()
            cold.invalidate()
        }
        #expect(await replies.creates.isEmpty)
        let online = try await launch(replies)
        online.chats.connectivity(online: false)
        let starts = online.newWorkspace.starts
        let visible = try #require(starts.first { $0.id == a.id })
        visible.presented = true
        online.chats.connectivity(online: true)
        online.resumeStarts()
        online.resumeStarts()
        for start in starts {
            await start.flight?.value
            let chat = try #require(start.opened)
            #expect(chat.chatID == start.progress.chatID)
            let store = try #require(online.chats.store(for: chat))
            #expect(store.openingAfterSend == (start === visible))
            let draft = try await cache.attachments.draft(chat)
            #expect(draft?.text.string == start.composedText)
            await store.sender.posting?.value
            if start.id == a.id {
                #expect(draft?.items.map(\.id) == ["later"])
                await complete(store.sender)
                let posted = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
                let delivered = posted.filter { $0.chatId == chat.chatID }.map(\.userMessageId)
                #expect(delivered == ids)
            }
        }
        #expect(await replies.creates.count == 2)
        #expect(online.newWorkspace.starts.isEmpty && online.newWorkspace.text == "at home")
    }

    @Test func emptyStartKeepsDraftAndCreatesNoPrompt() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        let home = scope.newWorkspace
        #expect(!home.canCreate)
        let empty = try #require(home.begin(in: scope, sending: false))
        home.text = "still unsent"
        let another = try #require(home.begin(in: scope, sending: false))
        #expect(home.text.isEmpty && empty.messages.isEmpty && another.messages.isEmpty)
        empty.presented = true
        for item in [empty, another] {
            await item.flight?.value
            let chat = try #require(item.opened)
            #expect(try await cache.sendQueue(chat).isEmpty)
            #expect(scope.chats.store(for: chat)?.composer.text == item.words)
            #expect(scope.chats.store(for: chat)?.openingAfterSend == false)
        }
        #expect(await replies.posts.isEmpty)
    }

    @Test func replayDenialsRecoverOnlyTheOriginalWorkspaceAndPrompt() async throws {
        await server.scenario("receipt")
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        scope.newWorkspace.text = "check this"
        let original = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let id = try #require(original.messages.first?.id)
        await original.flight?.value
        #expect(original.progress.phase == .uncertain)
        await scope.newWorkspace.settled()
        scope.invalidate()
        let next = try await launch(transport)
        let restored = try #require(next.newWorkspace.starts.first)
        restored.check(in: next)
        restored.check(in: next)
        await restored.flight?.value
        #expect(restored.progress.phase == .uncertain && restored.messages.first?.id == id)
        restored.check(in: next)
        await restored.flight?.value
        let chat = try #require(restored.opened)
        await next.chats.store(for: chat)?.sender.posting?.value
        let creates = await transport.creates
        #expect(creates.count == 3 && creates.allSatisfy { $0.0 == original.request && $0.1 == original.id })
        let posted = try await transport.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posted.map(\.userMessageId) == [id] && posted.first?.chatId == original.progress.chatID)
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
    }

    @Test(arguments: [true, false])
    func lostMembershipDuringCreateOrOptionsCannotDispatch(_ atCreate: Bool) async throws {
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        await transport.interrupt(atCreate: atCreate) { scope.organization = { nil } }
        scope.newWorkspace.text = "keep here"
        let start = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await start.flight?.value
        #expect(start.opened == nil && start.messages.first?.text == "keep here")
        #expect(await transport.posts.isEmpty)
        await scope.newWorkspace.settled()
        let saved = try await NewSessionStorage(cache: cache, owner: scope.key).load()
        #expect(saved?.starts.first?.attempt?.workspace == start.receipt.workspace)
        #expect(saved?.starts.first?.waiting == start.messages)
    }

    @Test func failedStorageBeforePostCannotLoseOrDispatchThePrompt() async throws {
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        let home = scope.newWorkspace
        home.text = "retain me"
        await home.settled()
        try await cache.purge(scope.key.account)
        let item = try #require(home.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(home.storageProblem && item.messages.first?.text == "retain me")
        #expect(await transport.creates.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func twoRestoresAfterReceiptUseOnlyItsWorkspaceAndOriginalQueueIDs() async throws {
        let transport = CreationReplies(server)
        let scope = try await launch(transport)
        let home = scope.newWorkspace
        home.text = "One"
        await transport.interrupt(atCreate: false) { scope.startsActive = false }
        let start = try #require(home.begin(in: scope, sending: true))
        start.words = ComposerText("Two")
        start.enqueue()
        start.words = ComposerText("Unsent")
        let ids = start.messages.map(\.id)
        await start.flight?.value
        let chat = try #require(start.destination)
        await home.settled()
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let frozen = try #require(try await disk.load())
        #expect(frozen.starts.first?.destination == chat)
        scope.invalidate()
        await transport.interrupt(atCreate: false) {}
        let next = try await launch(transport)
        let item = try #require(next.newWorkspace.starts.first)
        item.check(in: next)
        await item.flight?.value
        #expect(item.opened == chat)
        await next.newWorkspace.settled()
        let store = try #require(next.chats.store(for: chat))
        await store.sender.posting?.value
        let posts = await transport.posts
        #expect(!posts.isEmpty)
        let sent = try posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0).userMessageId }
        let waiting = store.sender.queue.entries.map(\.id).filter { !sent.contains($0) }
        #expect(sent + waiting == ids)
        next.invalidate()

        // The queue transaction succeeded. The old source is still on disk.
        _ = try await disk.save(frozen, copied: [])
        for _ in 0..<2 {
            let cold = try await launch(transport)
            let restored = try #require(cold.newWorkspace.starts.first)
            #expect(restored.destination == chat && restored.messages.isEmpty)
            #expect(restored.composedText == "Unsent")
            #expect(restored.progress.firstID == ids.first)
            await cold.newWorkspace.settled()
            cold.invalidate()
        }
        #expect(await transport.posts == posts)
        #expect(await transport.creates.count == 1)
    }

    @Test func lateCreateAfterLeavingCannotDeliverToAnotherOrganization() async throws {
        let transport = CreationReplies(server)
        let app = AppDependencies(transport: transport, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.settled()
        await scope.workspaces.loadRepositories()
        guard case .listing(let list) = scope.workspaces.repositories.value,
              let row = list.repositories?.first else { throw ShellError.missingFixture }
        scope.newWorkspace.choose(row)
        scope.newWorkspace.text = "First organization"
        let other = app.session.organizations[1].id
        await transport.interrupt(atCreate: true) { app.session.select(other) }
        let start = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let id = start.messages.first?.id
        await start.flight?.value
        let next = try #require(app.session.scope)
        await next.newWorkspace.settled()
        #expect(next.key.organizationID == other && next.newWorkspace.starts.isEmpty && next.newWorkspace.text.isEmpty)
        #expect(await transport.posts.isEmpty)
        app.session.select(scope.key.organizationID)
        let restored = try #require(app.session.scope)
        await restored.newWorkspace.settled()
        let saved = try #require(restored.newWorkspace.starts.first)
        #expect(saved.id == start.id && saved.messages.first?.id == id && saved.progress.chatID == start.progress.chatID)
    }

    @Test func lostTargetAcknowledgementRechecksTheCheckoutWithoutCreatingAgain() async throws {
        await server.scenario("lostTarget")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let choice = NewSessionStart(scope: project.startScope(row), selected: "release/2.0").merging(into: "develop")
        draft.projects.pickStart(choice, in: project)
        await draft.recheckStarts(in: scope.workspaces)
        draft.text = "Only here"
        let start = try #require(draft.begin(in: scope, sending: true))
        let firstID = start.messages.first?.id
        await start.flight?.value
        #expect(start.receipt.targets?[row.repository]?.submitted == true)
        #expect(await server.sentAttachments.isEmpty)
        let chat = try #require(start.destination)
        await draft.settled()
        scope.invalidate()

        let restored = try await launch()
        let item = try #require(restored.newWorkspace.starts.first)
        #expect(item.messages.first?.id == firstID)
        item.check(in: restored)
        await item.flight?.value
        #expect(item.opened == chat)
        await restored.chats.store(for: chat)?.sender.posting?.value
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.count == 1)
        #expect(await server.startCheckouts[chat.workspace.workspaceID]?[row.repository]?.writes == 1)
    }
}

extension WorkspaceStartTests {
    @Test func namedRefusalOnReplayKeepsTheFirstRequestAcrossRelaunch() async throws {
        await server.scenario("retryMissing")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        draft.text = "Keep the same key"
        let item = try #require(draft.begin(in: scope, sending: true))
        let message = try #require(item.messages.first)
        await item.flight?.value
        item.check(in: scope)
        await item.flight?.value
        #expect(item.progress.phase == .uncertain && item.messages == [message])
        #expect(draft.starts.first === item && draft.text.isEmpty)
        await draft.settled()
        scope.invalidate()
        await server.scenario("accepted")
        let cold = try await launch()
        let restored = try #require(cold.newWorkspace.starts.first)
        #expect(restored.receipt.intent == item.receipt.intent)
        cold.resumeStarts()
        await restored.flight?.value
        #expect(await server.startAttempts.count == 2)
        #expect(await server.sentAttachments.isEmpty)
        restored.check(in: cold)
        await restored.flight?.value
        let chat = try #require(restored.opened)
        await cold.chats.store(for: chat)?.sender.posting?.value
        let attempts = await server.startAttempts
        #expect(attempts.count == 3 && attempts.allSatisfy { $0.1 == item.id && $0.0 == item.request })
        #expect(await server.sentAttachments.count == 1)
    }

    @Test func closedPullBeforeReplayAndChangedCheckoutNeverForwardWords() async throws {
        await server.scenario("loseCreate")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let key = project.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Stay on this checkout"
        let item = try #require(draft.begin(in: scope, sending: true))
        let prompt = item.messages
        await item.flight?.value
        draft.text = "Independent"
        for mode in ["closedPull", "closingPull", "changedHead", "changedTarget"] {
            await server.scenario(mode)
            item.check(in: scope)
            await item.flight?.value
            if mode == "closedPull" { #expect(await server.startAttempts.count == 1) }
            else { #expect(item.destination != nil) }
            #expect(item.messages == prompt && draft.text == "Independent" && item.opened == nil)
            #expect(await server.sentAttachments.isEmpty)
        }
        #expect(await server.startAttempts.count == 2)
    }
}

extension WorkspaceStartTests {
    @Test func closedPullAfterReceiptCanKeepTheWordsInItsOwnChat() async throws {
        await server.scenario("loseCreate")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let key = project.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Original"
        let start = try #require(draft.begin(in: scope, sending: true))
        await start.flight?.value
        await server.scenario("closingPull")
        start.check(in: scope)
        await start.flight?.value
        let chat = try #require(start.destination)
        draft.text = "Independent"
        start.words = ComposerText("Later")
        start.keepAsDraft(in: scope)
        await start.flight?.value
        #expect(start.opened == chat && draft.text == "Independent")
        #expect(try await cache.attachments.draft(chat)?.text.string == "Original\n\nLater")
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func terminalPendingSourceReturnsOnlyItsOwnPrompt() async throws {
        await server.scenario("changedComputer")
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.text = "Original"
        let item = try #require(draft.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(item.destination != nil && item.returned && draft.starts.isEmpty)
        #expect(draft.text == "Original" && draft.failure == .refused("cloud_computer_changed"))
        #expect(await server.sentAttachments.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func acknowledgedLegacyHandoffKeepsItsChatIDAndOwnerThroughTwoLaunches() async throws {
        let scope = try await launch()
        let draft = scope.newWorkspace
        let request = try #require(draft.startRequest(in: scope.workspaces, verify: true))
        var intent = CloudCreateIntent()
        let id = intent.key(for: request) { UUID().uuidString.lowercased() }
        let answer = try await server.createWorkspace(scope.key, request, key: id)
        let chat = ChatCacheKey(workspace: scope.key.workspace(answer.workspace.id), chatID: UUID().uuidString.lowercased())
        var receipt = NewSessionProjectReceipt(intent, project: nil, branch: nil, agentName: nil, choice: nil)
        receipt.workspace = chat.workspace
        let original = PendingMessage(id: UUID().uuidString.lowercased(), text: "First", attachments: [])
        let saved = NewSessionSnapshot(text: "Later", attachments: [], waiting: [original],
                                       destination: chat, receipt: id, attempt: receipt)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        _ = try await disk.save(saved, copied: [])
        try await cache.save(intent, account: scope.key.account, organizationID: scope.key.organizationID)
        let address = SavedReadScope.organization(scope.key.organizationID)
        let old = try #require(try await cache.savedRead("newSession.v1", in: address, of: scope.key.account))
        var body = try #require(try JSONSerialization.jsonObject(with: old.value) as? [String: Any])
        var attempt = try #require(body["attempt"] as? [String: Any])
        var legacy = try #require(attempt["intent"] as? [String: Any])
        legacy["body"] = nil
        attempt["intent"] = legacy
        body["attempt"] = attempt
        let change = SavedReadChange("newSession.v1", in: address, value: try JSONSerialization.data(withJSONObject: body))
        try await cache.save([change], of: scope.key.account, at: Date())
        scope.invalidate()
        for _ in 0..<2 {
            let cold = try await launch()
            let start = try #require(cold.newWorkspace.starts.first)
            #expect(start.destination == chat && start.receipt.intent == intent && start.messages == [original])
            #expect(start.composedText == "Later" && cold.newWorkspace.text.isEmpty && cold.newWorkspace.interrupted == nil)
            await cold.newWorkspace.settled()
            cold.invalidate()
        }
        let resumed = try await launch()
        let known = try #require(resumed.newWorkspace.starts.first)
        resumed.resumeStarts()
        await known.flight?.value
        #expect(known.opened == chat)
        #expect(await server.startAttempts.count == 1)
    }
}

extension WorkspaceStartTests {
    private func complete(_ sender: ChatSender) async {
        for _ in 0..<60 {
            await sender.posting?.value
            await sender.refreshDelivered()
            await sender.drain()
            if sender.queue.pause != nil || sender.queue.entries.isEmpty { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        await sender.posting?.value
    }

    @Test(arguments: [true, false])
    func heldPostGuardsBothMessagesAgainstTheOriginalCount(_ stopped: Bool) async throws {
        let replies = CreationReplies(server)
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        await replies.holdPost(until: gate.stream)
        await server.stopsAt("2.3.4")
        let scope = try await launch(replies)
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText("Second")
        item.enqueue()
        let ids = item.messages.map(\.id)
        await item.flight?.value
        let chat = try #require(item.opened)
        let sender = try #require(scope.chats.store(for: chat)?.sender)
        for _ in 0..<100 where await replies.posts.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await replies.posts.count == 1)
        #expect(try await cache.sendQueue(chat).entries.last?.expectedStopCount == "2.3.4")
        if stopped { await server.stopsAt("2.4.4") }
        gate.continuation.finish()
        await complete(sender)
        let posts = await replies.posts
        let sent = try posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0).userMessageId }
        #expect(sent == (stopped ? Array(ids.prefix(1)) : ids))
        #expect((sender.queue.pause == .stop) == stopped)
        for post in posts {
            let body = try #require(try JSONSerialization.jsonObject(with: post) as? [String: Any])
            #expect(body["expectedStopCount"] as? String == "2.3.4")
        }
    }

    private var photo: PromptAttachment {
        let data = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 32)).jpegData(withCompressionQuality: 0.8) {
            UIColor.red.setFill()
            $0.fill(CGRect(x: 0, y: 0, width: 40, height: 32))
        }
        return PromptAttachment(id: "photo", name: "Photo.jpg", content: .image(data, mimeType: "image/jpeg"))
    }

    @Test(arguments: [true, false])
    func photoRetainsCountThroughUploadAndEditingRestoresPreview(_ stopped: Bool) async throws {
        let replies = CreationReplies(server)
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        await replies.holdUploads(until: gate.stream)
        await server.stopsAt("1.2.3")
        let scope = try await launch(replies)
        scope.newWorkspace.restore([photo])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.remove(try #require(item.messages.first), edit: true)
        #expect(item.attachments.first?.preview != nil)
        item.enqueue()
        await item.flight?.value
        let chat = try #require(item.opened)
        let sender = try #require(scope.chats.store(for: chat)?.sender)
        #expect(try await cache.sendQueue(chat).entries.first?.expectedStopCount == "1.2.3")
        if stopped { await server.stopsAt("1.2.4") }
        gate.continuation.finish()
        await complete(sender)
        #expect((sender.queue.pause == .stop) == stopped)
        #expect(await server.sentAttachments.count == (stopped ? 0 : 1))
    }

    @Test func failedCountReadThenBlankFollowUpCannotStrandOrDuplicate() async throws {
        let scope = try await launch()
        await server.scenario("unreadableCount")
        scope.newWorkspace.text = "Once"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText(" ")
        await item.flight?.value
        #expect(item.messages.count == 1 && item.opened == nil)
        #expect(await server.sentAttachments.isEmpty)
        await server.scenario("accepted")
        item.check(in: scope)
        await item.flight?.value
        let chat = try #require(item.opened)
        await scope.chats.store(for: chat)?.sender.posting?.value
        #expect(try await cache.attachments.draft(chat) == nil)
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.count == 1)
    }

    @Test func destinationDraftIsNeverReplacedByALateHandoff() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        await replies.interrupt(atCreate: false) { scope.startsActive = false }
        scope.newWorkspace.text = "Start"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(scope.owningStart(for: .workspace(chat.workspace)) == .starting(scope.key, item.id))
        #expect(scope.owningStart(for: .chat(chat)) == .starting(scope.key, item.id))
        #expect(scope.owningStart(for: .chat(.init(workspace: chat.workspace, chatID: "other"))) == nil)
        let composer = try #require(scope.chats.store(for: chat)?.composer)
        await composer.load()
        composer.text = ComposerText("Independent")
        await composer.bring(photo)
        await composer.settled()
        await replies.interrupt(atCreate: false) {}
        scope.startsActive = true
        item.check(in: scope)
        await item.flight?.value
        let draft = try #require(try await cache.attachments.draft(chat))
        #expect(draft.text.string == "Independent" && draft.items.map(\.id) == ["photo"])
        #expect(item.composedText == "Start" && item.opened == nil)
    }

    @Test func committedSourceCanNeverReappearOfflineOrQueueAgain() async throws {
        let scope = try await launch()
        let home = scope.newWorkspace
        home.text = "Handed off"
        let item = try #require(home.begin(in: scope, sending: false))
        await item.flight?.value
        let chat = try #require(item.opened)
        await home.settled()
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let snapshot = NewSessionSnapshot(text: "", attachments: [], starts: [item.snapshot])
        _ = try await disk.save(snapshot, copied: [])
        #expect(try await disk.recover(snapshot).starts.isEmpty)
        scope.invalidate()
        for _ in 0..<2 {
            let cold = try await launch()
            cold.chats.connectivity(online: false)
            #expect(cold.newWorkspace.starts.isEmpty)
            #expect(try await cache.attachments.draft(chat)?.text.string == "Handed off")
            await cold.newWorkspace.settled()
            cold.invalidate()
        }
    }

    @Test func unreadableUnsentTileDoesNotBecomeAPrunableFailure() async throws {
        let scope = try await launch()
        scope.chats.connectivity(online: false)
        scope.newWorkspace.restore([photo])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await scope.newWorkspace.settled()
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let files = cache.attachments, owner = scope.key
        let bytes = try await files.newSessionFile("photo", account: owner.account, organizationID: owner.organizationID)
        try await files.pruneNewSessionFiles(keeping: [], account: owner.account, organizationID: owner.organizationID)
        await #expect(throws: (any Error).self) { try await disk.load() }
        scope.invalidate()
        let next = try await launch().newWorkspace
        #expect(next.storageProblem && !next.loadedDraft)
        next.restore([PromptAttachment(id: "later", name: "Later.txt", content: .text("Later"))])
        try await files.saveNewSessionFile(bytes, id: "photo", account: owner.account, organizationID: owner.organizationID)
        next.retrySaving()
        await next.settled()
        #expect(!next.storageProblem && next.loadedDraft)
        let restored = try #require(try await disk.load())
        #expect(restored.attachments.first?.ready?.id == "later")
        #expect(restored.starts.first?.attachments.first?.ready == item.attachments.first?.ready)
        #expect(try await files.newSessionFile("photo", account: owner.account, organizationID: owner.organizationID) == bytes)
    }

    @Test(arguments: ["otherBase", "extraCheckout", "otherOrder"])
    func firstDetailMustMatchEveryFrozenCheckout(_ change: String) async throws {
        await server.scenario("many")
        let scope = try await launch()
        let home = scope.newWorkspace
        await home.projects.refresh(in: scope)
        await home.projects.agents.waitForLoad()
        let project = try #require(home.projects.rows?.first { $0.repositories.count > 1 })
        home.projects.choose(project)
        await home.recheckStarts(in: scope.workspaces)
        home.text = "Original only"
        await server.scenario(change)
        let item = try #require(home.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(item.destination != nil && item.opened == nil && item.messages.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }

    /// A project keeps the name its repository had when it joined. GitHub renamed it since, and the workspace says so.
    @Test func aRenamedRepositoryStillGetsItsFirstMessage() async throws {
        let scope = try await launch()
        let home = scope.newWorkspace
        home.text = "Goes to the renamed one"
        let request = try #require(home.startRequest(in: scope.workspaces, verify: true))
        await server.rename(request.repository, to: "example/renamed", number: nil)
        let item = try #require(home.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(item.opened != nil && item.opened == item.destination)
        #expect(await server.sentAttachments.count == 1)
    }

    /// Only GitHub's number tells a renamed repository of several from one that took another's place in the project.
    @Test func aRenamedRepositoryOfSeveralIsKnownByItsNumber() async throws {
        await server.scenario("many")
        let scope = try await launch()
        let home = scope.newWorkspace
        await home.projects.refresh(in: scope)
        await home.projects.agents.waitForLoad()
        let project = try #require(home.projects.rows?.first { $0.repositories.count > 1 })
        home.projects.choose(project)
        await home.recheckStarts(in: scope.workspaces)
        home.text = "Original only"
        scope.startCheckDelay = .seconds(600)
        let source = try #require(project.repositories.last)
        await server.rename(source.repository, to: "example/renamed", number: nil)
        let item = try #require(home.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(item.opened == nil && item.progress.phase == .creating)

        await server.rename(source.repository, to: "example/renamed", number: "404")
        item.retry(in: scope)
        await item.flight?.value
        #expect(item.opened == nil && item.progress.phase == .uncertain)
        #expect(await server.sentAttachments.isEmpty)

        await server.rename(source.repository, to: "example/renamed", number: source.repositoryId)
        item.retry(in: scope)
        await item.flight?.value
        #expect(item.opened != nil && item.opened == item.destination)
        #expect(await server.sentAttachments.count == 1)
        #expect(await server.startAttempts.count == 1)
    }

    /// The number comes with the checkout's first report. One that couldn't be prepared never reports, so the wait ends,
    /// and the start still goes on by itself if the number comes late.
    @Test(.timeLimit(.minutes(1))) func aNumberThatDoesNotComeEndsTheWait() async throws {
        await server.scenario("many")
        let scope = try await launch()
        let home = scope.newWorkspace
        await home.projects.refresh(in: scope)
        await home.projects.agents.waitForLoad()
        let project = try #require(home.projects.rows?.first { $0.repositories.count > 1 })
        home.projects.choose(project)
        await home.recheckStarts(in: scope.workspaces)
        home.text = "Original only"
        scope.startCheckDelay = .zero
        let source = try #require(project.repositories.last)
        await server.rename(source.repository, to: "example/renamed", number: nil)
        let item = try #require(home.begin(in: scope, sending: true))
        try await sessionWait { item.progress.phase == .uncertain }
        #expect(item.opened == nil)
        #expect(await server.sentAttachments.isEmpty)

        await server.rename(source.repository, to: "example/renamed", number: source.repositoryId)
        try await sessionWait { item.opened != nil }
        #expect(item.opened == item.destination)
        #expect(await server.sentAttachments.count == 1)
        #expect(await server.startAttempts.count == 1)
    }

    @Test func freshRefusalWithOccupiedHomeSurvivesRelaunchWithoutReposting() async throws {
        let scope = try await launch()
        await server.scenario("missingAtSubmit")
        scope.newWorkspace.text = "Rejected"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        scope.newWorkspace.text = "Independent"
        await item.flight?.value
        await scope.newWorkspace.settled()
        scope.invalidate()
        await server.scenario("accepted")
        let next = try await launch()
        let restored = try #require(next.newWorkspace.starts.first)
        next.resumeStarts()
        await restored.flight?.value
        restored.check(in: next)
        await restored.flight?.value
        #expect(restored.receipt.intent == item.receipt.intent && restored.messages.first?.text == "Rejected")
        #expect(next.newWorkspace.text == "Independent")
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func stoppedReceiptRequiresExplicitWake() async throws {
        let scope = try await launch()
        await server.scenario("idleAfterCreate")
        scope.newWorkspace.text = "Resume"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let chat = try #require(item.destination)
        scope.resumeStarts()
        await item.flight?.value
        #expect(item.progress.phase.rawValue == "stopped")
        #expect(await server.explicitStarts.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
        item.wake(in: scope)
        await item.flight?.value
        await scope.chats.store(for: chat)?.sender.posting?.value
        #expect(item.opened == chat)
        #expect(await server.explicitStarts == [chat.workspace])
        #expect(await server.sentAttachments.count == 1)
    }

    @Test func noModelsCanRecheckWithoutSilentSubstitution() async throws {
        await server.scenario("accepted")
        let scope = try await launch()
        let home = scope.newWorkspace
        await home.projects.refresh(in: scope)
        await home.projects.agents.waitForLoad()
        home.text = "Wait for access"
        await server.scenario("noModels")
        let item = try #require(home.begin(in: scope, sending: true))
        await item.flight?.value
        #expect(item.opened == nil && item.receipt.correctionWorkspaceID != nil)
        #expect(await server.sentAttachments.isEmpty)
        await server.scenario("accepted")
        item.retry(in: scope)
        await item.flight?.value
        let chat = try #require(item.opened)
        await scope.chats.store(for: chat)?.sender.posting?.value
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.count == 1)
    }

    @Test func emptyStartReopensTheOriginalChatAfterRelaunch() async throws {
        let scope = try await launch()
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await item.flight?.value
        let chat = try #require(item.opened)
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch()
        await cold.workspaces.openWorkspace(chat.workspace)
        await cold.workspaces.loadSessions(in: chat.workspace, fresh: true)
        #expect(cold.workspaces.startSession(in: chat.workspace) == chat)
        #expect(cold.workspaces.startSession(in: chat.workspace, fresh: true) != chat)
        let resource = try #require(cold.workspaces.sessions(in: chat.workspace))
        let list = try #require(resource.value)
        resource.retain(list.deleting(chat.chatID))
        #expect(cold.workspaces.startSession(in: chat.workspace) != chat)
    }

    @Test func groupFollowsProjectEvenWhenFirstOverrideIsForAnotherRepository() async throws {
        let scope = try await launch()
        let json = """
        {"organizationId":"\(scope.key.organizationID)","name":"Both","level":"organization",
         "id":"77777777-0000-4000-8000-000000000002","repositories":[
         {"repository":"example/one","repositoryId":"1"},{"repository":"example/two","repositoryId":"2","defaultBranch":"main"}]}
        """
        let project = try JSONDecoder().decode(CloudProject.self, from: Data(json.utf8))
        var intent = CloudCreateIntent()
        let key = intent.key(for: project.request(bases: [:])) { UUID().uuidString.lowercased() }
        let receipt = NewSessionProjectReceipt(intent, project: project, branch: nil, agentName: nil, choice: nil)
        let saved = NewSessionSnapshot(text: "", attachments: [], receipt: key, attempt: receipt,
                                       progress: .init(chatID: "chat", since: Date()))
        let item = try #require(WorkspaceStart(saved: saved, home: scope.newWorkspace))
        let groups = scope.workspaces.groups(now: Date(), starts: [item])
        #expect(groups.first?.key.repository == "example/one")
    }
}

extension WorkspaceStartTests {
    @Test func senderOnlyAdoptsAnUnknownCountForItsExactChat() async throws {
        let scope = try await launch()
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await item.flight?.value
        let chat = try #require(item.opened)
        let sender = try #require(scope.chats.store(for: chat)?.sender)
        sender.adoptStopCountIfUnknown("1.2.3", for: ChatCacheKey(workspace: chat.workspace, chatID: "other"))
        #expect(sender.lastStopCount == nil)
        sender.adoptStopCountIfUnknown("1.2.3", for: chat)
        sender.adoptStopCountIfUnknown("1.2.4", for: chat)
        #expect(sender.lastStopCount == "1.2.3")
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [true, false])
    func countSurvivesRelaunchBetweenAdmissions(_ stopped: Bool) async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        await server.stopsAt("2.3.4")
        let save = scope.chats.savedQueue
        scope.chats.savedQueue = { [weak scope] sender in
            save(sender)
            if !sender.queue.entries.isEmpty {
                sender.pathOnline = false
                scope?.startsActive = false
            }
        }
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText("Second")
        item.enqueue()
        let ids = item.messages.map(\.id)
        await item.flight?.value
        await scope.newWorkspace.settled()
        let chat = try #require(item.destination)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let saved = try #require(try await disk.load()?.starts.first)
        #expect(saved.progress?.stopCount == "2.3.4")
        #expect(saved.waiting.map(\.id) == Array(ids.suffix(1)))
        #expect(try await cache.sendQueue(chat).entries.first?.expectedStopCount == "2.3.4")
        #expect(await replies.posts.isEmpty)
        scope.invalidate()
        if stopped { await server.stopsAt("2.4.4") }
        let next = try await launch(replies)
        let restored = try #require(next.newWorkspace.starts.first)
        restored.check(in: next)
        await restored.flight?.value
        let sender = try #require(next.chats.store(for: chat)?.sender)
        await complete(sender)
        let posted = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posted.map(\.userMessageId) == (stopped ? [] : ids))
        #expect((sender.queue.pause == .stop) == stopped)
        if stopped { #expect(sender.queue.entries.map(\.id) == ids) }
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [403, 404], [false, true])
    func accessDenialRequiresExplicitReplayOfTheSameBytes(_ status: Int, _ afterCommit: Bool) async throws {
        let replies = CreationReplies(server)
        let code = status == 403 ? "github_cloud_access_denied" : "github_repository_unavailable"
        await replies.denyOnce(CloudRefusal(status: status, code: code, repository: "example/project"), afterCommit: afterCommit)
        let scope = try await launch(replies)
        scope.newWorkspace.text = "Only after I check"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let original = try #require(item.messages.first)
        let intent = item.receipt.intent
        await item.flight?.value
        await scope.newWorkspace.settled()
        #expect(item.progress.manualRetry == true)
        #expect(item.destination == nil && item.progress.phase == .uncertain)
        scope.resumeStarts()
        await item.flight?.value
        #expect(await replies.intents == [intent])
        scope.invalidate()
        let next = try await launch(replies)
        let restored = try #require(next.newWorkspace.starts.first)
        next.chats.connectivity(online: false)
        next.resumeStarts()
        next.chats.connectivity(online: true)
        next.resumeStarts()
        await restored.flight?.value
        #expect(restored.messages == [original] && restored.opened == nil)
        #expect(await replies.intents == [intent])
        #expect(await replies.posts.isEmpty)
        restored.retry(in: next)
        await restored.flight?.value
        let chat = try #require(restored.opened)
        await next.chats.store(for: chat)?.sender.posting?.value
        let attempts = await replies.intents
        #expect(attempts == [intent, intent] && intent.body != nil)
        #expect(attempts.allSatisfy { $0.key == item.id && $0.body == intent.body })
        #expect(chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        let posts = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posts.map(\.userMessageId) == [original.id] && posts.first?.chatId == item.progress.chatID)
    }

    /// The server refuses these before it makes anything: the words go back to the draft with the reason, and nothing
    /// asks again by itself.
    @Test(arguments: [(403, "pro_required"), (403, "organization_member_on_hold"), (409, "cloud_unavailable"), (409, "project_unavailable"),
                      (404, "not_found")])
    func aDefiniteRefusalReturnsTheDraft(_ status: Int, _ code: String) async throws {
        let replies = CreationReplies(server)
        await replies.denyOnce(CloudRefusal(status: status, code: code), afterCommit: false)
        let scope = try await launch(replies)
        scope.startCheckDelay = .zero
        var checks = 0
        scope.recheckMembership = { checks += 1 }
        let draft = scope.newWorkspace
        let source = try #require(draft.selections.first?.scope)
        await scope.workspaces.starts.load(source, pulls: false)
        draft.text = "Keep these words"
        let item = try #require(draft.begin(in: scope, sending: true))
        item.presented = status == 403
        await item.flight?.value
        await draft.settled()
        #expect(item.returned && draft.starts.isEmpty && draft.text == "Keep these words")
        #expect(draft.failure == .refused(code) && checks == (status == 409 ? 0 : 1))
        #expect(scope.workspaces.starts[source]?.denied != true)
        #expect(await replies.intents.count == 1)
        #expect(await replies.posts.isEmpty)
    }

    @Test func offlineCheckCannotHideManualReplay() async throws {
        await server.scenario("retryMissing")
        let scope = try await launch()
        scope.newWorkspace.text = "Original"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        item.retry(in: scope)
        await item.flight?.value
        #expect(item.progress.manualRetry == true)
        scope.chats.connectivity(online: false)
        item.retry(in: scope)
        #expect(item.progress.phase == .uncertain)
        scope.chats.connectivity(online: true)
        scope.resumeStarts()
        await item.flight?.value
        #expect(item.progress.phase == .uncertain && item.progress.manualRetry == true)
        #expect(await server.startAttempts.count == 2)
        #expect(await server.sentAttachments.isEmpty)
    }

    private func duringCopy(_ replies: CreationReplies, in scope: OrganizationStores,
                            perform: @escaping @MainActor @Sendable () -> Void) async {
        await replies.interrupt(atCreate: false) { [weak scope] in
            guard let scope, let chat = scope.newWorkspace.starts.first?.destination,
                  let composer = scope.chats.store(for: chat)?.composer else { return }
            let mirror = composer.mirrored
            composer.mirrored = { [weak composer] text, files in
                mirror(text, files)
                if text == "A" {
                    composer?.mirrored = mirror
                    perform()
                }
            }
        }
    }

    @Test(arguments: [true, false], [true, false])
    func interruptedCopyReplacesOnlyItsOwnUnchangedDraft(_ independentEdit: Bool, _ withFile: Bool) async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        await duringCopy(replies, in: scope) { [weak scope] in scope?.chats.connectivity(online: false) }
        if withFile {
            scope.newWorkspace.restore([PromptAttachment(id: "prior", name: "Prior.txt", content: .text("Prior"))])
        }
        scope.newWorkspace.text = "A"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.opened == nil && item.editable)
        let composer = try #require(scope.chats.store(for: chat)?.composer)
        await composer.settled()
        #expect(try await cache.attachments.draft(chat)?.text.string == "A")
        item.words = ComposerText("AB")
        if withFile {
            item.removeAttachment("prior")
            item.restore([PromptAttachment(id: "later", name: "Later.txt", content: .text("Later"))])
        }
        if independentEdit {
            if !withFile { composer.text = ComposerText("Independent") }
            await composer.bring(photo)
            await composer.settled()
        }
        await scope.newWorkspace.settled()
        scope.invalidate()
        let next = try await launch(replies)
        let restored = try #require(next.newWorkspace.starts.first)
        restored.check(in: next)
        await restored.flight?.value
        let draft = try #require(try await cache.attachments.draft(chat))
        if independentEdit {
            #expect(restored.opened == nil && restored.composedText == "AB")
            #expect(draft.text.string == (withFile ? "A" : "Independent"))
            #expect(draft.items.map(\.id) == (withFile ? ["prior", "photo"] : ["photo"]))
        } else {
            #expect(restored.opened == chat && draft.text.string == "AB")
            #expect(draft.items.compactMap(\.file) == (withFile ? ["later"] : []))
            #expect(next.newWorkspace.starts.isEmpty)
        }
        #expect(await replies.intents.count == 1)
        #expect(await replies.posts.isEmpty)
    }

    @Test func lateFileAndPhotoDuringCommitGoToTheExactChat() async throws {
        let replies = CreationReplies(server)
        let first = try await launch(replies)
        let writes = NewSessionWrites()
        let scope = OrganizationStores(key: first.key, generation: UUID(), transport: replies, cache: cache,
                                       isPersonal: false, now: Date.init, draftWrites: writes)
        scope.organization = first.organization
        await scope.newWorkspace.settled()
        scope.newWorkspace.choose(try #require(first.newWorkspace.repository))
        first.invalidate()
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        await duringCopy(replies, in: scope) {
            writes.stream.enqueue { for await _ in gate.stream {} }
        }
        scope.newWorkspace.text = "A"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        let deadline = ContinuousClock.now + .seconds(5)
        while !item.progress.committed && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try #require(item.progress.committed && item.opened == nil)
        let chat = try #require(item.destination)
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString + ".txt")
        defer { try? FileManager.default.removeItem(at: file) }
        try Data("notes".utf8).write(to: file)
        let picker: any AttachmentComposer = item
        picker.addFiles([file])
        if case .image(let data, _) = photo.content { picker.addCameraPhoto(data) }
        gate.continuation.finish()
        await item.flight?.value
        let composer = try #require(scope.chats.store(for: chat)?.composer)
        let end = ContinuousClock.now + .seconds(5)
        while composer.items.compactMap(\.file).count < 2 && ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(10))
        }
        await composer.settled()
        #expect(item.opened == chat && scope.newWorkspace.attachments.isEmpty)
        let saved = try #require(try await cache.attachments.draft(chat))
        #expect(saved.text.string == "A")
        #expect(saved.items.first?.name == file.lastPathComponent)
        #expect(saved.items.last?.kind == .photo && saved.items.compactMap(\.file).count == 2)
        let selected = PhotosPickerItem(itemIdentifier: UUID().uuidString)
        picker.addPhotos([selected])
        #expect(composer.photos.contains(selected))
        #expect(item.attachments.isEmpty && scope.newWorkspace.attachments.isEmpty)
        #expect(await replies.posts.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test(arguments: ["finish", "cancel", "edit", "revoked"])
    func waitingSpeechBelongsToItsOriginalDraft(_ change: String) async throws {
        let scope = try await launch()
        scope.chats.connectivity(online: false)
        scope.newWorkspace.text = "Queued"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let original = item.messages
        item.words = ComposerText("reply here.")
        item.selection = NSRange(location: 10, length: 0)
        item.restore([photo])
        let engine = VoiceInputTests.ScriptedEngine()
        let voice = VoiceInput { engine }
        await item.dictate(voice, in: scope)
        engine.onEvent?(.words("Yes", isFinal: false))
        engine.settlesOnFinish = "Yes"
        if change == "cancel" {
            item.cancelDictation(voice, in: scope)
            #expect(item.finishDictation(voice, in: scope) == nil)
        } else {
            let finishing = try #require(item.finishDictation(voice, in: scope))
            #expect(item.finishDictation(voice, in: scope) == nil)
            if change == "edit" {
                item.words = ComposerText("new words")
                item.selection = NSRange(location: 4, length: 5)
            }
            if change == "revoked" { scope.organization = { nil } }
            await finishing.value
        }
        let expected = change == "finish" ? "reply here yes." : change == "edit" ? "new words yes" : "reply here."
        #expect(!item.dictating && item.messages == original && item.composedText == expected)
        if change == "edit" { #expect(item.selection == NSRange(location: 4, length: 5)) }
        if change == "finish" { #expect(item.selection == NSRange(location: 14, length: 0)) }
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        #expect(saved.id == item.id && saved.composedText == expected && saved.messages == original)
        #expect(saved.attachments.map(\.id) == [photo.id])
        #expect(await server.startAttempts.isEmpty)
    }

    private func waitingPull(_ scenario: String) async throws -> (OrganizationStores, WorkspaceStart) {
        await server.scenario("first")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        let project = try #require(draft.projects.selected)
        let key = project.startScope(try #require(project.repositories.first))
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Keep this review"
        draft.restore([photo])
        await server.scenario(scenario)
        let item = try #require(draft.begin(in: scope, sending: true))
        item.words = ComposerText("Follow-up")
        draft.text = "Independent"
        await item.flight?.value
        return (scope, item)
    }

    @Test func knownClosureKeepsUnsentPhotoThroughReopenAndRelaunch() async throws {
        let (scope, item) = try await waitingPull("closedAfterCreate")
        let chat = try #require(item.destination)
        #expect(item.startNotice == .kept(214) && item.receipt.keepingDraft == true)
        #expect(scope.owningStart(for: .chat(chat)) == .starting(scope.key, item.id))
        await scope.newWorkspace.settled()
        scope.invalidate()
        await server.scenario("first")
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.startNotice == .kept(214) && saved.messages == item.messages)
        #expect(saved.receipt.intent == item.receipt.intent && saved.receipt.choice == item.receipt.choice)
        saved.keepAsDraft(in: cold)
        await saved.flight?.value
        #expect(saved.opened == chat && cold.newWorkspace.text == "Independent")
        #expect(cold.newWorkspace.finished[item.id]?.chat == chat)
        #expect(cold.chats.store(for: chat)?.picked == saved.receipt.choice)
        let draft = try #require(try await cache.attachments.draft(chat))
        #expect(draft.text.string == "Keep this review\n\nFollow-up" && draft.items.first?.file == photo.id)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func absenceBeforePostAllowsOnlyAnExplicitReplacement() async throws {
        let (scope, item) = try await waitingPull("closedPull")
        #expect(item.startNotice == .closed(214) && item.destination == nil && !item.progress.submitted)
        let original = item.messages
        let pick = try #require(item.receipt.starts?.first?.start.choosing("main"))
        await server.scenario("first")
        scope.resumeStarts()
        await item.flight?.value
        #expect(await server.startAttempts.isEmpty)
        await scope.workspaces.starts.load(pick.scope, pulls: false)
        item.replaceSource(pick, in: scope)
        #expect(item.request.sourceBranch == nil && item.request.baseBranch == "main")
        #expect(item.messages == original && item.composedText == "Follow-up")
        #expect(scope.newWorkspace.text == "Independent")
        #expect(await server.startAttempts.isEmpty)
        item.retry(in: scope)
        await item.flight?.value
        #expect(await server.startAttempts.count == 1)
        #expect(item.opened != nil)
    }

    @Test func failedPullReadDoesNotAuthorizeAReplacementOrAnAutomaticPost() async throws {
        let (scope, item) = try await waitingPull("unconfirmedPull")
        #expect(item.startNotice == .unchecked(214))
        let original = item.receipt.intent
        let pick = try #require(item.receipt.starts?.first?.start.choosing("main"))
        item.replaceSource(pick, in: scope)
        scope.resumeStarts()
        await item.flight?.value
        #expect(item.messages.first?.attachments.first?.id == photo.id && item.opened == nil)
        #expect(item.receipt.intent == original && item.receipt.keepingDraft != true)
        item.retry(in: scope)
        await item.flight?.value
        #expect(item.opened == item.destination && item.opened != nil)
        #expect(await server.startAttempts.count == 1)
    }
}

extension WorkspaceStartTests {
    @Test func replayRequiresMatchingCheckoutEvenAfterChoosingANewTarget() async throws {
        let (scope, item) = try await waitingPull("loseCreate")
        let original = item.receipt.intent, messages = item.messages
        for mode in ["closedPull", "empty", "unconfirmedReplay", "changedHead", "changedTarget"] {
            await server.scenario(mode)
            item.retry(in: scope)
            await item.flight?.value
            let attempts = await server.startAttempts
            #expect(attempts.count == (mode == "closedPull" || mode == "empty" ? 1 : 2))
            #expect(attempts.allSatisfy { $0.0 == original.request && $0.1 == item.id })
            #expect(item.receipt.intent == original && item.messages == messages && item.opened == nil)
            #expect(item.startNotice == (mode == "changedTarget" ? .target(nil) : .unchecked(214)))
            #expect(await server.sentAttachments.isEmpty)
        }
        let issue = try #require(item.targetIssue)
        let chat = try #require(item.destination)
        item.replaceTarget(issue.start.merging(into: "main"))
        await scope.newWorkspace.settled()
        scope.invalidate()

        await server.scenario("changedHead")
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.messages == messages && saved.receipt.intent == original && saved.progress.manualRetry == true)
        saved.retry(in: cold)
        await saved.flight?.value
        #expect(saved.opened == nil && saved.messages == messages && saved.startNotice == .unchecked(214))
        #expect(await server.sentAttachments.isEmpty)
        await server.scenario("first")
        saved.retry(in: cold)
        await saved.flight?.value
        #expect(saved.opened == chat)
        #expect(await server.startAttempts.count == 2)
        #expect(await server.startCheckouts[chat.workspace.workspaceID]?[issue.scope.repository]?.writes == 0)
    }

    @Test func inaccessibleKeptChatRechecksOnlyItsReceipt() async throws {
        let (scope, item) = try await waitingPull("closedAfterCreate")
        let chat = try #require(item.destination)
        let original = item.receipt.intent, messages = item.messages
        await server.scenario("closedDenied")
        item.keepAsDraft(in: scope)
        await item.flight?.value
        #expect(item.startNotice == .unchecked(214) && item.opened == nil && item.messages == messages)
        await scope.newWorkspace.settled()
        scope.invalidate()
        await server.scenario("first")
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.startNotice == .unchecked(214) && saved.receipt.intent == original && saved.messages == messages)
        saved.retry(in: cold)
        await saved.flight?.value
        #expect(saved.opened == chat)
        #expect(try await cache.attachments.draft(chat)?.items.first?.file == photo.id)
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func wrappedCreationReadsTheActualCheckout() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: false))
        await item.flight?.value
        let workspace = try #require(item.opened?.workspace)
        let row = try await scope.chats.bridges[workspace].request("workspace.get", [
            "workspaceId": .string(workspace.workspaceID), "repository": .string(item.request.repository)
        ], timeout: .seconds(2))
        let branch = try #require(item.progress.created?.branch)
        #expect(row.objectValue?["branch"] == .string(branch))
        #expect(row.objectValue?["id"] == .string(workspace.workspaceID))
        #expect(await replies.intents == [item.receipt.intent])
    }

    @Test func pickingAnotherAgentWaitsForCheckEvenAfterRelaunch() async throws {
        let replies = CreationReplies(server, removeOnCreate: true)
        let scope = try await launch(replies)
        let home = scope.newWorkspace
        home.picked = .init(agent: "codex", model: "gpt-5.5", permissionMode: "bypass")
        home.text = "First"
        let item = try #require(home.begin(in: scope, sending: true))
        let original = try #require(item.messages.first)
        let intent = item.receipt.intent
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.receipt.correctionWorkspaceID == chat.workspace.workspaceID)
        await home.settled()
        scope.invalidate()

        let reopened = try await launch(replies)
        let blocked = try #require(reopened.newWorkspace.starts.first)
        reopened.resumeStarts()
        await blocked.flight?.value
        #expect(blocked.receipt.correctionWorkspaceID == chat.workspace.workspaceID)
        #expect(await replies.posts.isEmpty)
        blocked.replaceAgent(.init(agent: "claude", model: "", permissionMode: ""), in: reopened)
        #expect(blocked.receipt.choice?.agent == "claude" && blocked.receipt.correctionWorkspaceID == nil)
        #expect(blocked.progress.manualRetry == true && blocked.startNotice == nil)
        blocked.words = ComposerText("Still unsent")
        await reopened.newWorkspace.settled()
        reopened.invalidate()

        let cold = try await launch(replies)
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.opened == nil && saved.messages == [original])
        #expect(await replies.posts.isEmpty)
        saved.retry(in: cold)
        await saved.flight?.value
        #expect(saved.opened == chat)
        await cold.chats.store(for: chat)?.sender.posting?.value
        #expect(await replies.intents == [intent])
        let posts = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posts.map(\.userMessageId) == [original.id] && posts.first?.agentId == .claude)
        #expect(try await cache.attachments.draft(chat)?.text.string == "Still unsent")
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [true, false])
    func transientCreateRetriesTheSameIntentAutomatically(_ reconnect: Bool) async throws {
        let replies = CreationReplies(server)
        let error = URLError(reconnect ? .notConnectedToInternet : .networkConnectionLost)
        await replies.denyOnce(error, afterCommit: !reconnect)
        let scope = try await launch(replies)
        if !reconnect { scope.startCheckDelay = .milliseconds(20) }
        scope.newWorkspace.text = "Keep the same request"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let message = try #require(item.messages.first)
        let intent = item.receipt.intent
        await item.flight?.value
        if reconnect {
            #expect(item.progress.manualRetry != true && item.progress.phase == .uncertain)
            scope.chats.connectivity(online: false)
            scope.resumeStarts()
            #expect(item.progress.phase == .offline)
            #expect(await replies.intents == [intent])
            scope.chats.connectivity(online: true)
            scope.resumeStarts()
        } else {
            await item.scheduledCheck?.value
        }
        await item.flight?.value
        let chat = try #require(item.opened)
        await scope.chats.store(for: chat)?.sender.posting?.value
        #expect(await replies.intents == [intent, intent])
        #expect(intent.body != nil && chat.workspace.workspaceID == "99999999-aaaa-4999-8999-000000000001")
        let posts = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posts.map(\.userMessageId) == [message.id] && posts.first?.chatId == item.progress.chatID)
    }
}

extension WorkspaceStartTests {
    @Test func stoppedBeforePostingNeverCreatesOnReconnect() async throws {
        let scope = try await launch()
        scope.chats.connectivity(online: false)
        scope.newWorkspace.text = "Offline"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await scope.newWorkspace.settled()
        item.stop(in: scope)
        await scope.newWorkspace.settled()
        scope.invalidate()
        let next = try await launch()
        let saved = try #require(next.newWorkspace.starts.first)
        next.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == .cancelled && saved.messages == item.messages)
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.workspaceStops.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test(arguments: [true, false])
    func stopDuringCreateOrOptionsFencesLateSuccess(_ atCreate: Bool) async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        let gate = AsyncStream<Void>.makeStream(), reached = AsyncStream<Void>.makeStream()
        await replies.interrupt(atCreate: atCreate) {
            reached.continuation.finish()
            for await _ in gate.stream {}
        }
        scope.newWorkspace.text = "Do not send"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        for await _ in reached.stream {}
        item.stop(in: scope)
        gate.continuation.finish()
        await item.flight?.value
        await scope.newWorkspace.settled()
        let chat = try #require(item.destination)
        #expect(item.opened == nil && item.messages.first?.text == "Do not send")
        #expect(await server.workspaceStops == [chat.workspace])
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(await replies.posts.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
        #expect(await replies.intents == [item.receipt.intent])
    }

    @Test func stoppedBaseSurvivesUnchangedReplyAndTwoLaunches() async throws {
        await server.scenario("baseWait")
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        scope.newWorkspace.restore([photo])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let chat = try #require(item.destination)
        item.words = ComposerText("Second")
        item.enqueue()
        item.words = ComposerText("Still typing")
        scope.newWorkspace.text = "Other"
        await server.scenario("unchangedStop")
        item.stop(in: scope)
        await item.flight?.value
        #expect(item.progress.end == .stopping)
        #expect(await server.workspaceStops == [chat.workspace])
        await scope.newWorkspace.settled()
        scope.invalidate()
        await server.scenario("lostStop")
        for _ in 0..<2 {
            let cold = try await launch()
            let saved = try #require(cold.newWorkspace.starts.first)
            cold.resumeStarts()
            await saved.flight?.value
            #expect(saved.progress.end == .cancelled)
            #expect(saved.messages == item.messages && saved.composedText == "Still typing")
            #expect(saved.receipt.intent == item.receipt.intent && saved.destination == chat)
            #expect(cold.newWorkspace.text == "Other")
            await cold.workspaces.openHome(refresh: true)
            let rows = cold.workspaces.groups(now: Date(), starts: cold.newWorkspace.starts).flatMap(\.rows)
            #expect(!rows.isEmpty)
            #expect(!rows.contains { $0.id == chat.workspace.workspaceID })
            await cold.newWorkspace.settled()
            cold.invalidate()
        }
        #expect(await server.startAttempts.count == 1)
        #expect(await server.workspaceStops == [chat.workspace, chat.workspace])
        #expect(await server.sentAttachments.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
    }

    @Test(arguments: ["github_cloud_access_denied", "github_authorization_expired", "github_authorization_changed",
                      "github_repository_unavailable", "repository_branch_not_found"])
    func stopBeforeReceiptUsesExactReplayAndWaitsForExplicitAccessCheck(_ code: String) async throws {
        let replies = CreationReplies(server)
        await server.scenario("loseCreate")
        let scope = try await launch(replies)
        scope.newWorkspace.text = "Original"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let status = code == "github_cloud_access_denied" ? 403 : code.hasPrefix("github_authorization_") ? 409 : 404
        await replies.denyOnce(CloudRefusal(status: status, code: code), afterCommit: false)
        item.stop(in: scope)
        await item.flight?.value
        await scope.newWorkspace.settled()
        scope.invalidate()
        let next = try await launch(replies)
        let saved = try #require(next.newWorkspace.starts.first)
        next.resumeStarts()
        await saved.flight?.value
        #expect(await replies.intents == [item.receipt.intent, item.receipt.intent])
        #expect(saved.progress.manualRetry == true && saved.progress.end == .stopping)
        saved.retry(in: next)
        await saved.flight?.value
        #expect(await server.workspaceStops.count == 1)
        #expect(await replies.intents == Array(repeating: item.receipt.intent, count: 3))
        #expect(await replies.posts.isEmpty)
    }

    @Test func stopSurvivesTerminationBeforeTheNextDraftWrite() async throws {
        await server.scenario("baseWait")
        let first = try await launch()
        let writes = NewSessionWrites()
        let scope = OrganizationStores(key: first.key, generation: UUID(), transport: server, cache: cache,
                                       isPersonal: false, now: Date.init, draftWrites: writes)
        scope.organization = first.organization
        await scope.newWorkspace.settled()
        scope.newWorkspace.choose(try #require(first.newWorkspace.repository))
        first.invalidate()
        scope.newWorkspace.text = "Keep this"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        await scope.newWorkspace.settled()
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        writes.stream.enqueue { for await _ in gate.stream {} }
        item.words = ComposerText("Second")
        item.restore([photo])
        item.enqueue()
        item.words = ComposerText("Later")
        item.stop(in: scope)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let saved = try #require(try await disk.load()?.starts.first)
        #expect(saved.progress?.end == .stopping && saved.attempt?.intent == item.receipt.intent)
        #expect(saved.waiting == item.messages && saved.text == "Later")
        #expect(await server.workspaceStops.isEmpty)
        scope.invalidate()
    }

    @Test func failedStopWriteCannotClaimSuccessOrDeliver() async throws {
        await server.scenario("baseWait")
        let scope = try await launch()
        scope.newWorkspace.text = "Held"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        try await cache.purge(scope.key.account)
        item.stop(in: scope)
        await item.flight?.value
        await scope.newWorkspace.settled()
        #expect(scope.newWorkspace.storageProblem && item.progress.end != .cancelled)
        #expect(await server.workspaceStops.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test(arguments: [true, false])
    func terminalFailureKeepsVisibleOrIndependentDraftsApart(_ visible: Bool) async throws {
        await server.scenario("changedComputer")
        let scope = try await launch()
        let home = scope.newWorkspace
        home.text = "First"
        let item = try #require(home.begin(in: scope, sending: true))
        item.presented = visible
        if !visible { home.text = "Another" }
        item.words = ComposerText("Next")
        item.enqueue()
        item.words = ComposerText("Draft")
        await item.flight?.value
        #expect(!item.returned && item.progress.end == .failed && home.starts.first === item)
        #expect(home.text == (visible ? "" : "Another"))
        await home.settled()
        scope.invalidate()
        await server.scenario("accepted")
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(await server.startAttempts.count == 1)
        #expect(saved.messages == item.messages && saved.composedText == "Draft")
        let again = try #require(cold.newWorkspace.restart(saved, in: cold))
        #expect(again.id != saved.id && again.receipt.intent.body == saved.receipt.intent.body)
        #expect(again.messages == saved.messages && again.composedText == saved.composedText)
        #expect(cold.newWorkspace.restart(saved, in: cold) == nil)
        await again.flight?.value
        #expect(await server.startAttempts.count == 2)
    }
}

extension WorkspaceStartTests {
    @Test(arguments: ["stoppedElsewhere", "stoppedDuringAllocation"])
    func externalStopNeverAdmitsTheOriginalMessage(_ scenario: String) async throws {
        await server.scenario(scenario)
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.progress.end == (scenario == "stoppedElsewhere" ? .cancelled : .parked))
        #expect(item.messages.first?.text == "First")
        #expect(await server.sentAttachments.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func stopHintReconcilesOnlyItsOwnWaitingStart() async throws {
        await server.scenario("baseWait")
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        let first = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await first.flight?.value
        scope.newWorkspace.text = "Second"
        let second = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await second.flight?.value
        let key = try #require(first.destination?.workspace)
        await server.scenario("stoppedElsewhere")
        scope.workspaces.gathering = .zero
        scope.workspaces.hinted(WorkspaceHint(organizationID: key.organizationID, workspaceID: key.workspaceID))
        await scope.workspaces.hintsRead()
        await first.flight?.value
        #expect(first.progress.end == .cancelled && second.progress.end == nil)
        #expect(first.messages.first?.text == "First" && second.messages.first?.text == "Second")
        #expect(await server.workspaceStops.isEmpty)
        #expect(await server.startAttempts.count == 2)
        scope.invalidate()
    }

    @Test func parkedWorkspaceKeepsWordsWithoutWakingAfterRelaunch() async throws {
        await server.scenario("stoppedDuringAllocation")
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        scope.newWorkspace.restore([photo])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText("Later")
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.progress.end == .parked)
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        saved.keepAsDraft(in: cold)
        await saved.flight?.value
        #expect(saved.opened == chat)
        let draft = try #require(try await cache.attachments.draft(chat))
        #expect(draft.text.string == "First\n\nLater" && draft.items.first?.id == photo.id)
        #expect(await server.explicitStarts.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
    }

    @Test func lostAccessDuringStopPreventsNetworkUntilReauthorized() async throws {
        await server.scenario("baseWait")
        let scope = try await launch()
        scope.newWorkspace.text = "Original"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let identity = scope.organization
        item.stop(in: scope)
        scope.organization = { nil }
        await item.flight?.value
        #expect(item.progress.end == .stopping)
        #expect(await server.workspaceStops.isEmpty)
        scope.organization = identity
        scope.resumeStarts()
        await item.flight?.value
        #expect(item.progress.end == .cancelled)
        #expect(await server.workspaceStops.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func stopNoticeDuringOptionsFencesQueueAdmission() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        scope.workspaces.gathering = .zero
        await replies.interrupt(atCreate: false) { [weak scope, server] in
            guard let scope, let chat = scope.newWorkspace.starts.first?.destination else { return }
            await server.scenario("stoppedElsewhere")
            scope.workspaces.hinted(WorkspaceHint(organizationID: scope.key.organizationID, workspaceID: chat.workspace.workspaceID))
        }
        scope.newWorkspace.text = "Do not admit"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        await scope.workspaces.hintsRead()
        scope.resumeStarts()
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.progress.end == .cancelled && item.messages.first?.text == "Do not admit")
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(await replies.posts.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
    }

    @Test func untouchedPageRecoversOrderedMessagesAndFilesAcrossTwoLaunches() async throws {
        await server.scenario("changedComputer")
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.text = "First"
        let tile = photo
        draft.restore([tile])
        let item = try #require(draft.begin(in: scope, sending: true))
        item.words = ComposerText("Second")
        item.enqueue()
        let ids = item.messages.map(\.id)
        await item.flight?.value
        #expect(item.returned && draft.starts.isEmpty)
        await draft.settled()
        scope.invalidate()
        for _ in 0..<2 {
            let cold = try await launch()
            let page = cold.newWorkspace
            #expect(page.shownFailure == .refused("cloud_computer_changed"))
            #expect(page.text == "First\n\nSecond" && page.attachments.first?.prepared == tile)
            #expect(page.starts.isEmpty)
            await page.settled()
            let disk = NewSessionStorage(cache: cache, owner: cold.key)
            #expect(try await disk.load()?.waiting.map(\.id) == ids)
            cold.invalidate()
        }
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test func stopBeforeFirstJournalCommitRestoresBothIndependentStarts() async throws {
        let first = try await launch()
        let writes = NewSessionWrites()
        let scope = OrganizationStores(key: first.key, generation: UUID(), transport: server, cache: cache,
                                       isPersonal: false, now: Date.init, draftWrites: writes)
        scope.organization = first.organization
        await scope.newWorkspace.settled()
        let draft = scope.newWorkspace
        draft.choose(try #require(first.newWorkspace.repository))
        first.invalidate()
        scope.chats.connectivity(online: false)
        draft.text = "First"
        await draft.settled()
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        writes.stream.enqueue { for await _ in gate.stream {} }
        let a = try #require(draft.begin(in: scope, sending: true))
        draft.text = "Second"
        draft.restore([photo])
        let b = try #require(draft.begin(in: scope, sending: true))
        a.stop(in: scope)
        draft.text = "Still writing"
        b.stop(in: scope)
        let disk = NewSessionStorage(cache: cache, owner: scope.key)
        let restored = try #require(try await disk.load())
        #expect(restored.text == "Still writing")
        #expect(restored.starts.map(\.waiting) == [b.messages, a.messages])
        #expect(restored.starts.compactMap { $0.attempt?.intent } == [b.receipt.intent, a.receipt.intent])
        #expect(restored.starts.allSatisfy { $0.progress?.end == .stopping && $0.progress?.submitted == false })
        #expect(await server.startAttempts.isEmpty)
        scope.invalidate()
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [false, true])
    func stopBeforeAdmissionNeverAllocates(_ refreshing: Bool) async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        let gate = AsyncStream<Void>.makeStream(), reached = AsyncStream<Void>.makeStream()
        if refreshing {
            await replies.beforeCreate {
                reached.continuation.finish()
                for await _ in gate.stream {}
            }
        } else {
            await replies.denyOnce(CloudRefusal(status: 409, code: "cloud_computer_preparing"), afterCommit: false)
        }
        scope.newWorkspace.text = "Keep"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        if refreshing {
            for await _ in reached.stream {}
        } else {
            await item.flight?.value
            #expect(item.progress.phase == .preparing)
        }
        item.stop(in: scope)
        gate.continuation.finish()
        await item.flight?.value
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch(replies)
        cold.resumeStarts()
        let saved = try #require(cold.newWorkspace.starts.first)
        await saved.flight?.value
        #expect(saved.progress.end == .cancelled && saved.messages == item.messages)
        #expect(await replies.intents.count == (refreshing ? 0 : 1))
        #expect(await server.startAttempts.isEmpty)
        #expect(await server.workspaceStops.isEmpty)
        #expect(await replies.posts.isEmpty)
    }

    @Test func failedStopSidecarSurvivesImmediateOwnerSwitch() async throws {
        let app = AppDependencies(transport: server, credentials: { FixtureTransport.account },
                                  cache: cache, now: Date.init, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.newWorkspace.settled()
        await scope.workspaces.loadRepositories()
        guard case .listing(let list) = scope.workspaces.repositories.value,
              let row = list.repositories?.first else { throw ShellError.missingFixture }
        scope.newWorkspace.choose(row)
        await server.scenario("baseWait")
        scope.newWorkspace.text = "Keep"
        scope.newWorkspace.restore([photo])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        await scope.newWorkspace.settled()
        let chat = try #require(item.destination)
        let url = try #require(cache.attachments.url("file", in: chat))
        let org = url.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let stop = org.appending(path: "new-session/pending.stop")
        try FileManager.default.createDirectory(at: stop, withIntermediateDirectories: false)
        item.stop(in: scope)
        #expect(scope.newWorkspace.storageProblem && item.stopWriteFailed)
        try FileManager.default.removeItem(at: stop)
        app.session.select(app.session.organizations[1].id)
        app.session.select(scope.key.organizationID)
        await server.scenario("baseReady")
        let next = try #require(app.session.scope)
        await next.newWorkspace.settled()
        let saved = try #require(next.newWorkspace.starts.first)
        next.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == .parked && saved.messages == item.messages)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func externalStopDuringOptionsWithoutHintFencesFirstSend() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        await replies.interrupt(atCreate: false) { [server] in
            await server.scenario("stoppedAfterOptions")
            await server.stopsAt("2.4.4")
        }
        scope.newWorkspace.text = "Keep"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.progress.end == .parked && item.messages.first?.text == "Keep")
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(await replies.posts.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
    }

    @Test func wakeAfterPartialTransferOffersRemainingDraft() async throws {
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        await server.stopsAt("2.3.4")
        let save = scope.chats.savedQueue
        scope.chats.savedQueue = { [weak scope] sender in
            save(sender)
            if !sender.queue.entries.isEmpty {
                sender.pathOnline = false
                scope?.startsActive = false
            }
        }
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText("Second")
        item.restore([photo])
        item.enqueue()
        item.words = ComposerText("Later")
        await item.flight?.value
        await scope.newWorkspace.settled()
        let chat = try #require(item.destination)
        scope.invalidate()
        await server.scenario("wokeAfterStop")
        await server.stopsAt("2.4.4")
        let next = try await launch(replies)
        let saved = try #require(next.newWorkspace.starts.first)
        saved.check(in: next)
        await saved.flight?.value
        #expect(saved.progress.end == .parked && saved.messages.map(\.text) == ["Second"])
        saved.keepAsDraft(in: next)
        await saved.flight?.value
        let draft = try #require(try await cache.attachments.draft(chat))
        #expect(draft.text.string == "Second\n\nLater" && draft.items.first?.id == photo.id)
        #expect(try await cache.sendQueue(chat).entries.map(\.expectedStopCount) == ["2.3.4"])
        #expect(await replies.posts.isEmpty)
    }

    @Test(arguments: ["photo", "appended", "inserted", "combined"])
    func retryIncludesNewEditsButKeepsUnsentFollowUp(_ edit: String) async throws {
        let followUp = edit != "photo"
        await server.scenario("changedComputer")
        let scope = try await launch()
        let draft = scope.newWorkspace
        draft.text = "First"
        let item = try #require(draft.begin(in: scope, sending: true))
        let id = item.messages.first?.id
        if followUp {
            item.words = ComposerText("Later")
            item.restore([PromptAttachment(id: "later", name: "Later.txt", content: .text("Later"))])
        }
        await item.flight?.value
        #expect(item.returned)
        draft.restore([photo])
        if edit == "appended" { draft.text += "\n\nAdded" }
        if edit == "inserted" { draft.text = "First\n\nAdded\n\nLater" }
        if edit == "combined" {
            draft.text = "First!\n\nLater"
            draft.text += "\n\nAdded"
        }
        let expected = edit == "combined" ? "First!\n\nAdded" : (followUp ? "First\n\nAdded" : "First")
        let field = draft.text
        await draft.settled()
        if edit == "combined" {
            let disk = NewSessionStorage(cache: cache, owner: scope.key)
            let saved = try #require(try await disk.load())
            #expect(saved.waiting.first?.id == id && saved.waiting.first?.text == "First!")
            #expect(saved.text == "Later\n\nAdded")
            #expect(saved.waiting.first?.attachments.map(\.id) == [photo.id])
            #expect(saved.attachments.map(\.id) == ["later"])
        }
        scope.invalidate()
        await server.scenario("accepted")
        let replies = CreationReplies(server)
        let uploads = AsyncStream<Void>.makeStream()
        defer { uploads.continuation.finish() }
        await replies.holdUploads(until: uploads.stream)
        let cold = try await launch(replies)
        #expect(cold.newWorkspace.text == field)
        cold.chats.connectivity(online: false)
        let again = try #require(cold.newWorkspace.begin(in: cold, sending: true))
        #expect(again.messages.count == 1 && again.messages.first?.id == id)
        #expect(again.messages.first?.text == expected)
        #expect(again.messages.first?.attachments.map(\.id) == [photo.id])
        #expect(again.composedText == (followUp ? "Later" : ""))
        #expect(again.attachments.map(\.id) == (followUp ? ["later"] : []))
        cold.chats.connectivity(online: true)
        cold.resumeStarts()
        await again.flight?.value
        let chat = try #require(again.opened)
        let sender = try #require(cold.chats.store(for: chat)?.sender)
        uploads.continuation.finish()
        await complete(sender)
        #expect(await server.sentAttachments == [[photo.name]])
        let posted = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posted.count == 1 && posted.first?.userMessageId == id)
        #expect(posted.first?.bubble?.retryText == expected)
        if followUp {
            let unsent = try #require(try await cache.attachments.draft(chat))
            #expect(unsent.text.string == "Later" && unsent.items.map(\.id) == ["later"])
        }
    }

    @Test func closedPullCancellationRequiresExplicitReceiptCheck() async throws {
        await server.scenario("loseCreate")
        let scope = try await launch()
        let draft = scope.newWorkspace
        await draft.projects.refresh(in: scope)
        await draft.projects.agents.waitForLoad()
        let project = try #require(draft.projects.selected)
        let row = try #require(project.repositories.first)
        let key = project.startScope(row)
        await scope.workspaces.starts.load(key, pulls: true)
        let pull = try #require(scope.workspaces.starts[key]?.pulls.value?.matches("#214").first)
        draft.projects.pickStart(NewSessionStart(scope: key, selected: nil).choosing(pull), in: project)
        draft.text = "Keep"
        let item = try #require(draft.begin(in: scope, sending: true))
        await item.flight?.value
        await server.scenario("closedPull")
        item.stop(in: scope)
        await item.flight?.value
        await draft.settled()
        scope.invalidate()
        let next = try await launch()
        let saved = try #require(next.newWorkspace.starts.first)
        next.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.manualRetry == true && saved.progress.phase == .uncertain)
        #expect(await server.startAttempts.count == 1)
        saved.retry(in: next)
        await saved.flight?.value
        let chat = try #require(saved.destination)
        #expect(saved.receipt.intent == item.receipt.intent && saved.messages == item.messages)
        #expect(await server.startAttempts.count == 2)
        #expect(await server.workspaceStops == [chat.workspace])
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func failedComputerWaitWithoutPendingSourceRetiresOnlyThatRow() async throws {
        await server.scenario("baseFailed")
        let replies = CreationReplies(server)
        let scope = try await launch(replies)
        scope.newWorkspace.text = "Keep"
        let image = photo
        scope.newWorkspace.restore([image])
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        let original = try #require(item.messages.first)
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.returned && scope.newWorkspace.text == "Keep")
        #expect(scope.newWorkspace.abandoned == [chat.workspace.workspaceID])
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch(replies)
        #expect(cold.newWorkspace.abandoned == [chat.workspace.workspaceID])
        await cold.workspaces.openWorkspace(chat.workspace)
        #expect(cold.workspaces.agentSource != chat.workspace)
        await cold.workspaces.openHome(refresh: true)
        let rows = cold.workspaces.groups(now: Date(), starts: cold.newWorkspace.starts).flatMap(\.rows)
        #expect(!rows.isEmpty && !rows.contains { $0.id == chat.workspace.workspaceID })
        #expect(await server.sentAttachments.isEmpty)
        let valid = cold.key.workspace(FixtureTransport.writableID)
        await cold.workspaces.openWorkspace(valid)
        #expect(cold.workspaces.agentSource == valid)
        await cold.workspaces.loadAgentOptions(valid)
        #expect(cold.workspaces.agentOptions(valid)?.value != nil)
        #expect(cold.newWorkspace.attachments.first?.ready == image && cold.newWorkspace.canCreate)

        await server.scenario("baseReady")
        let gate = AsyncStream<Void>.makeStream()
        gate.continuation.finish()
        await replies.holdUploads(until: gate.stream)
        let next = try #require(cold.newWorkspace.begin(in: cold, sending: true))
        #expect(next.id != item.id && next.request == item.request && next.messages == [original])
        await next.flight?.value
        let replacement = try #require(next.opened)
        #expect(replacement.workspace != chat.workspace)
        let store = try #require(cold.chats.store(for: replacement))
        await complete(store.sender)
        #expect(await replies.creates.map { $0.1 } == [item.id, next.id])
        let posted = try await replies.posts.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0) }
        #expect(posted.map(\.userMessageId) == [original.id])
        #expect(await server.sentAttachments == [[image.name]])
    }

    @Test(arguments: ["recoverable", "loseRecovery", "lateRecovery"])
    func capacityAfterRecoveryResumesByID(_ mode: String) async throws {
        await server.scenario(mode)
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true, now: Date() - 91))
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.progress.end == .recoverable)
        item.recover(in: scope)
        await item.flight?.value
        #expect(item.progress.end == nil && item.progress.phase == .creating)
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch()
        let restored = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await restored.flight?.value
        #expect(restored.progress.end == nil && restored.messages.first?.text == "First")
        if mode == "lateRecovery" {
            #expect(await server.sentAttachments.isEmpty)
            await server.scenario("capacityWait")
            cold.resumeStarts()
            await restored.flight?.value
            #expect(restored.progress.end == nil && restored.progress.phase == .creating)
        }
        await server.scenario("accepted")
        cold.workspaces.gathering = .zero
        cold.workspaces.hinted(WorkspaceHint(organizationID: cold.key.organizationID, workspaceID: chat.workspace.workspaceID))
        await cold.workspaces.hintsRead()
        await restored.flight?.value
        #expect(restored.opened == chat)
        #expect(await server.recoveries == [chat.workspace])
        #expect(await server.startAttempts.count == 1)
    }
}

extension WorkspaceStartTests {
    @Test func preparationRefusalCannotErasePriorReceiptUncertainty() async throws {
        let replies = CreationReplies(server)
        await server.scenario("loseCreate")
        let scope = try await launch(replies)
        scope.newWorkspace.text = "Keep"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let intent = item.receipt.intent
        await replies.denyOnce(CloudRefusal(status: 409, code: "cloud_computer_preparing"), afterCommit: false)
        item.check(in: scope)
        await item.flight?.value
        #expect(item.progress.submitted && item.destination == nil)
        item.stop(in: scope)
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(await replies.intents == [intent, intent, intent])
        #expect(await server.workspaceStops == [chat.workspace])
        #expect(item.progress.end == .parked && item.messages.first?.text == "Keep")
        #expect(await replies.posts.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [false, true])
    func staleFailureDuringRecoveryDoesNotRetireStopOrMaskNewFailure(_ stop: Bool) async throws {
        await server.scenario("lateRecovery")
        let scope = try await launch()
        scope.newWorkspace.text = "Keep"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        await item.flight?.value
        let chat = try #require(item.destination)
        let intent = item.receipt.intent
        item.recover(in: scope)
        await item.flight?.value
        #expect(item.progress.end == nil && item.canStop)
        if stop {
            item.stop(in: scope)
            await item.flight?.value
            #expect(item.progress.end == .stopping)
        }
        await scope.newWorkspace.settled()
        scope.invalidate()
        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == (stop ? .stopping : nil))
        await server.scenario(stop ? "accepted" : "failedAgain")
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == (stop ? .parked : .recoverable))
        #expect(saved.receipt.intent == intent && saved.messages.first?.text == "Keep")
        #expect(await server.recoveries == [chat.workspace])
        #expect(await server.workspaceStops == (stop ? [chat.workspace] : []))
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test(arguments: ["unconfirmedPull", "changedTarget", "closedAfterCreate"])
    func stopOwnsTheReceiptWhileDeliveryNeedsADecision(_ problem: String) async throws {
        let (scope, item) = try await waitingPull(problem)
        let chat = try #require(item.destination)
        let original = item.receipt.intent
        let waiting = item.messages
        #expect(item.startNotice != nil && item.canStop)
        await server.scenario("first")
        item.stop(in: scope)
        await item.flight?.value
        #expect(item.startNotice == nil && item.progress.end == .parked)
        #expect(item.messages == waiting && item.receipt.intent == original && !item.canQueue)
        #expect(await server.workspaceStops == [chat.workspace])
        await scope.newWorkspace.settled()
        scope.invalidate()

        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == .parked && saved.messages == waiting)
        saved.keepAsDraft(in: cold)
        #expect(!saved.canStop && !saved.canQueue)
        await saved.flight?.value
        #expect(saved.opened == chat && cold.newWorkspace.text == "Independent")
        let draft = try #require(try await cache.attachments.draft(chat))
        #expect(draft.text.string == "Keep this review\n\nFollow-up" && draft.items.first?.file == photo.id)
        #expect(await server.explicitStarts.isEmpty)
        #expect(await server.startAttempts.count == 1)
        #expect(await server.sentAttachments.isEmpty)
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
    }

    @Test func finishingSpeechCannotDismissAVisibleFailureOrSendTheFollowUp() async throws {
        await server.scenario("baseWait")
        let scope = try await launch()
        let home = scope.newWorkspace
        home.text = "Original"
        let item = try #require(home.begin(in: scope, sending: true))
        item.presented = true
        await item.flight?.value
        let message = try #require(item.messages.first)
        let engine = VoiceInputTests.ScriptedEngine()
        let voice = VoiceInput { engine }
        await item.dictate(voice, in: scope)
        engine.settlesOnFinish = "Later"
        await server.scenario("baseFailed")
        item.check(in: scope)
        await item.flight?.value
        #expect(item.progress.end == .failed && item.dictating)
        let finish = try #require(item.finishDictation(voice, in: scope))
        await finish.value
        #expect(item.awaitingDecision && !item.returned && home.text.isEmpty)
        #expect(item.composedText == "Later" && item.messages == [message])
        await home.settled()
        scope.invalidate()

        let cold = try await launch()
        let saved = try #require(cold.newWorkspace.starts.first)
        #expect(saved.composedText == "Later" && saved.messages == [message])
        await server.scenario("baseReady")
        let next = try #require(cold.newWorkspace.restart(saved, in: cold))
        await next.flight?.value
        let chat = try #require(next.opened)
        #expect(try await cache.attachments.draft(chat)?.text.string == "Later")
        let sender = try #require(cold.chats.store(for: chat)?.sender)
        #expect(sender.queue.entries.map(\.id) + [sender.queue.delivered?.id].compactMap { $0 } == [message.id])
    }
}

extension WorkspaceStartTests {
    @Test func externalStopSupersedesAnUnconfirmedPullWithoutReplaying() async throws {
        let (scope, item) = try await waitingPull("unconfirmedPull")
        let chat = try #require(item.destination)
        #expect(item.startNotice == .unchecked(214))
        await server.scenario("stoppedElsewhere")
        scope.workspaces.gathering = .zero
        scope.workspaces.hinted(WorkspaceHint(organizationID: scope.key.organizationID, workspaceID: chat.workspace.workspaceID))
        await scope.workspaces.hintsRead()
        await item.flight?.value
        #expect(item.progress.end == .cancelled && item.startNotice == nil)
        #expect(scope.newWorkspace.abandoned == [chat.workspace.workspaceID])
        #expect(item.messages.first?.attachments.first?.id == photo.id && item.composedText == "Follow-up")
        #expect(await server.startAttempts.count == 1)
        #expect(await server.workspaceStops.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func interruptedParkedDraftCanFinishWithoutRecopyingOrWaking() async throws {
        await server.scenario("stoppedDuringAllocation")
        let scope = try await launch()
        scope.newWorkspace.text = "First"
        let item = try #require(scope.newWorkspace.begin(in: scope, sending: true))
        item.words = ComposerText("Later")
        await item.flight?.value
        let chat = try #require(item.destination)
        let composer = try #require(scope.chats.store(for: chat)?.composer)
        let mirror = composer.mirrored
        composer.mirrored = { [weak composer, weak item, weak scope] text, files in
            mirror(text, files)
            guard text == "First\n\nLater", let item, let scope else { return }
            composer?.mirrored = mirror
            // The next change after staging marks the copy committed, just before its checkpoint.
            withObservationTracking { _ = item.progress.committed } onChange: {
                MainActor.assumeIsolated { scope.startsActive = false }
            }
        }
        item.keepAsDraft(in: scope)
        await item.flight?.value
        #expect(item.progress.committed && item.opened == nil && !scope.startsActive)
        composer.text = ComposerText("Later edit in the chat")
        await composer.settled()
        scope.startsActive = true
        scope.resumeStarts()
        await item.flight?.value
        #expect(item.opened == chat)
        #expect(try await cache.attachments.draft(chat)?.text.string == "Later edit in the chat")
        #expect(await server.explicitStarts.isEmpty)
        #expect(await server.sentAttachments.isEmpty)
    }
}

extension WorkspaceStartTests {
    @Test(arguments: [false, true])
    func stopSupersedesAgentChoiceAcrossRelaunch(_ picked: Bool) async throws {
        let replies = CreationReplies(server, removeOnCreate: true)
        let scope = try await launch(replies)
        let home = scope.newWorkspace
        home.picked = .init(agent: "codex", model: "gpt-5.5", permissionMode: "bypass")
        home.text = "First"
        let item = try #require(home.begin(in: scope, sending: true))
        item.words = ComposerText("Second")
        item.enqueue()
        item.words = ComposerText("Still writing")
        let messages = item.messages
        await item.flight?.value
        let chat = try #require(item.destination)
        #expect(item.receipt.correctionWorkspaceID == chat.workspace.workspaceID)
        let replacement = AgentChoice(agent: "claude", model: "", permissionMode: "")
        if picked { item.replaceAgent(replacement, in: scope) }
        let choice = item.receipt.choice
        #expect(choice?.agent == (picked ? "claude" : "codex"))
        scope.chats.connectivity(online: false)
        item.stop(in: scope)
        await item.flight?.value
        await home.settled()
        #expect(item.progress.end == .stopping && !item.canQueue)
        #expect(await server.workspaceStops.isEmpty)
        scope.invalidate()

        let cold = try await launch(replies)
        let saved = try #require(cold.newWorkspace.starts.first)
        cold.resumeStarts()
        await saved.flight?.value
        #expect(saved.progress.end == .parked && !saved.canStop)
        saved.replaceAgent(replacement, in: cold)
        #expect(saved.receipt.choice == choice && saved.messages == messages)
        #expect(saved.receipt.intent == item.receipt.intent)
        #expect(await server.workspaceStops == [chat.workspace])
        cold.chats.connectivity(online: false)
        saved.keepAsDraft(in: cold)
        await saved.flight?.value
        await cold.newWorkspace.settled()
        #expect(saved.progress.keepUnsent == true && saved.opened == nil && saved.messages == messages)
        cold.invalidate()

        let resumed = try await launch(replies)
        let copy = try #require(resumed.newWorkspace.starts.first)
        resumed.resumeStarts()
        await copy.flight?.value
        #expect(copy.opened == chat && copy.receipt.choice == choice)
        #expect(await server.workspaceStops == [chat.workspace])
        #expect(try await cache.sendQueue(chat).entries.isEmpty)
        #expect(try await cache.attachments.draft(chat)?.text.string == "First\n\nSecond\n\nStill writing")
        #expect(await replies.intents == [item.receipt.intent])
        #expect(await replies.posts.isEmpty)
        #expect(await server.explicitStarts.isEmpty)
    }
}
