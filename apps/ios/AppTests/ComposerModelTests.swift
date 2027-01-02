import Foundation
import os
import Testing
import UIKit
import UniformTypeIdentifiers
import ZerosCore
@testable import Zeros

/// The message you write in one chat: what it keeps, what it sends, and what comes back.
@MainActor struct ComposerModelTests {
    /// What went out, and whether that works.
    private final class Post {
        var sent: [SendContent] = []
        var error: SendError?

        func take(_ content: SendContent) throws {
            if let error { throw error }
            sent.append(content)
        }
    }

    private let folder = URL.temporaryDirectory.appending(path: "composer-model-" + UUID().uuidString)
    private let files: AttachmentFiles
    private let post = Post()
    private let pill = ComposerPill(kind: .file, value: "App/ActivityLead.swift")

    init() {
        files = AttachmentFiles(directory: folder)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    private func key(_ chat: String = "chat") -> ChatCacheKey {
        ChatCacheKey(environment: "fixture", accountID: "viewer", organizationID: "org",
                     workspaceID: "44444444-4444-4444-8444-444444444444", chatID: chat)
    }

    private func model(_ chat: String = "chat") -> ComposerModel {
        ComposerModel(key: key(chat), files: files, pause: .milliseconds(1))
    }

    private func item(_ id: String, _ state: ComposerItem.State = .uploaded(path: "a/one.png", absolutePath: "/w/a/one.png"),
                      kind: ComposerItem.Kind = .photo) -> ComposerItem {
        ComposerItem(id: id, kind: kind, name: id + ".png", detail: "1 KB", mimeType: "image/png", size: 4, file: id, state: state)
    }

    private func until(_ what: Comment, _ happened: () -> Bool) async {
        for _ in 0..<500 where !happened() { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(happened(), what)
    }

    // MARK: Kept

    @Test func theDraftKeepsItsWakeAcrossDeletionAndRelaunchUntilAnHourOrSend() async throws {
        let first = model(), now = Date()
        await first.load()
        first.text = ComposerText("a")
        #expect(first.claimDraftWake(at: now))
        first.clear()
        await first.settled()
        #expect(try await files.drafts(of: key().workspace.account).isEmpty)
        let next = model()
        await next.load()
        #expect(!next.claimDraftWake(at: now.addingTimeInterval(59 * 60)))
        #expect(next.claimDraftWake(at: now.addingTimeInterval(61 * 60)))
        next.text = ComposerText("send")
        next.send { try self.post.take($0) }
        await until("message sent") { next.isEmpty }
        #expect(next.claimDraftWake(at: now.addingTimeInterval(62 * 60)))
    }

    @Test func equalQuotesKeepTheirOwnAnswersAfterRelaunch() async throws {
        let first = model()
        await first.load()
        first.addQuote("same", answer: "earlier")
        first.addQuote("same", answer: "later")
        first.addQuote("old")
        await until("All three quotes have files") { first.items.count == 3 && first.items.allSatisfy { $0.file != nil } }
        await first.settled()
        let second = model()
        await second.load()
        #expect(second.items.map { $0.quotedAnswer(in: "chat") } == ["earlier", "later", nil])
        #expect(second.items.allSatisfy { $0.quotedAnswer(in: "other") == nil })
    }

    @Test func queuedEqualQuotesStillOpenTheirOwnAnswers() async throws {
        let first = model()
        await first.load()
        for answer in ["early", "late"] { first.addQuote("same", answer: answer) }
        await until("both quotes are ready") { first.items.count == 2 && first.items.allSatisfy { $0.file != nil } }
        var items = first.items
        for index in items.indices {
            let path = AttachmentPolicy.path(id: items[index].id, name: items[index].name)
            items[index].state = .uploaded(path: path, absolutePath: "/workspace/" + path)
        }
        let sent = ComposerMessage(ComposerText("fix both"), items: items)
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "queued", agentId: .claude,
                                         prompt: sent.prompt, startedAt: 0, bubble: sent.bubble)
        let queued = QueuedSend(try CloudPendingSend(request), id: "queued", text: "fix both",
                                attachments: items.map(\.name), createdAt: .now)
        first.clear()
        await first.settled()
        var queue = ChatSendQueue()
        queue.enqueue(queued)
        let kept = await ChatRegistry.sourceIDs(queue)
        #expect(kept == Set(items.map(\.id)))
        try await files.sweep(key().workspace.account, keeping: kept, before: .distantFuture)
        // An evicted preview must not disable navigation to the answer.
        try await files.delete(items[0].id, in: key())
        let edited = model()
        await edited.beginEditing(try JSONDecoder().decode(CloudPromptRequest.self, from: queued.plainBody))
        #expect(edited.items.map(\.id) == items.map(\.id))
        #expect(edited.items.map { $0.quotedAnswer(in: "chat") } == ["early", "late"])
        #expect(edited.items.allSatisfy { $0.canOpen && $0.quotedAnswer(in: "other") == nil })
    }

    @Test func wordsPillsAndTilesAreThereAgain() async throws {
        let first = model()
        await first.load()
        first.apply(ComposerText.Edit(text: ComposerText([.words("change "), .pill(pill)]), cursor: 8))
        #expect(first.hold(item("one", .preparing)))
        try await files.write(Data("four".utf8), as: "one", in: key())
        first.place(item("one", .waiting))
        await first.settled()

        let second = model()
        await second.load()
        #expect(second.text == first.text)
        #expect(second.items.map(\.id) == ["one"] && second.items.first?.state == .waiting)
        #expect(second.selection.location == 8)
    }

    @Test func whatYouWroteBeforeTheSavedOneCameStays() async throws {
        let first = model()
        await first.load()
        first.text = ComposerText("saved")
        await first.settled()

        let second = model()
        second.text = ComposerText("newer")
        await second.load()
        #expect(second.text == ComposerText("newer"))
        // Home's copy has no pills, so the saved one wins over it.
        let third = model()
        third.adopt("saved")
        await third.load()
        #expect(third.text == ComposerText("saved"))
    }

    @Test func nothingIsLeftOnceItWasEmptied() async throws {
        let first = model()
        await first.load()
        first.text = ComposerText("words")
        await first.settled()
        first.clear()
        await first.settled()
        #expect(try await files.draft(key()) == nil)
    }

    // MARK: Tiles

    @Test func theComposerSampleUploadsAPhotoInPieces() async throws {
        let sample = try #require(SessionSample.composer("composer-1"))
        let bridge = WorkspaceBridge { SessionSampleBridge(sample) }
        let model = ComposerModel(key: key(), files: files, bridge: bridge)
        await model.load()
        let size = AttachmentPolicy.pieceBytes + 3
        model.add(camera: Data(repeating: 42, count: size))
        let photo = try #require(model.items.first)
        let path = AttachmentPolicy.path(id: photo.id, name: photo.name)
        try await sessionWait(10) {
            model.items.first?.state == .uploaded(path: path, absolutePath: "/workspace/" + path)
        }
        let saved = try await bridge.request("attachment.write", [
            "attachmentId": .string(photo.id), "filename": .string(photo.name), "mimeType": "image/jpeg",
            "resolve": true, "base64": "",
        ], timeout: .seconds(5))
        #expect(saved.objectValue?["bytes"] == .integer(Int64(size)))
        await bridge.close()
    }

    /// A refused connection ends the workspace's news. The next try listens again, so the photo goes once it runs.
    @Test func aPhotoStillHearsThatTheWorkspaceRunsAfterARefusedConnection() async throws {
        let sample = try #require(SessionSample.composer("composer-1")), opened = OSAllocatedUnfairLock(initialState: 0)
        let asleep = CloudRefusal(status: 409, code: "cloud_workspace_not_running")
        let bridge = WorkspaceBridge(pause: { if $0 > .seconds(5) { try await Task.sleep(for: $0) } }) {
            switch opened.withLock({ $0 += 1; return $0 }) {
            case 1, 3: throw asleep
            case 2: throw CloudRefusal(status: 403, code: "cloud_workspace_access_denied")
            default: return SessionSampleBridge(sample)
            }
        }
        let model = ComposerModel(key: key(), files: files, bridge: bridge)
        await model.load()
        model.add(camera: Data(repeating: 42, count: 8))
        await until("the connection is refused") { opened.withLock { $0 } == 2 && model.items.first?.state == .waiting }
        try await Task.sleep(for: .milliseconds(100))
        #expect(opened.withLock { $0 } == 2, "A refused connection isn't tried again by itself")
        await model.retryFiles()
        await until("the photo is in the workspace") {
            if case .uploaded = model.items.first?.state { true } else { false }
        }
        model.invalidate()
        await bridge.close()
    }

    @Test func aTileComesBackToItsPlace() async {
        let model = model()
        model.show(ComposerText(), [item("one"), item("two"), item("three")])
        let undo = model.remove("two")
        #expect(model.items.map(\.id) == ["one", "three"])
        undo?()
        #expect(model.items.map(\.id) == ["one", "two", "three"])
        // Twice brings no second one.
        undo?()
        #expect(model.items.count == 3)
        model.move("three", to: 0)
        #expect(model.items.map(\.id) == ["three", "one", "two"])
    }

    @Test func aFullMessageSaysHowManyDidNotFit() throws {
        let model = model()
        model.show(ComposerText(), (1...99).map { item("\($0)") })
        #expect(model.room == 1)
        let urls = try (1...3).map { number in
            let url = folder.appending(path: "file\(number).txt")
            try Data("words".utf8).write(to: url)
            return url
        }
        model.add(urls)
        #expect(model.items.count == 100 && model.note == .leftOut(2))
    }

    @Test func aFileIsReadOrSaysWhyNot() async throws {
        let model = model()
        await model.load()
        let text = folder.appending(path: "notes.md"), archive = folder.appending(path: "old.zip")
        try Data("words".utf8).write(to: text)
        try Data("PK".utf8).write(to: archive)
        model.add([text, archive, folder.appending(path: "gone.txt")])
        #expect(model.items.count == 3)
        await until("all three were read") { !model.items.contains { $0.state == .preparing } }
        #expect(model.items.map(\.name) == ["notes.md", "old.zip", "gone.txt"])
        #expect(model.items[0].state == .waiting && model.items[0].size == 5)
        #expect(model.items[1].state == .notAllowed && model.items[2].state == .notFound)
        // The two that can't go don't hold the message back.
        #expect(model.canSend && !model.hasFailed)
    }

    @Test func longWordsBecomeATileAndShortOnesStayWords() async {
        let model = model()
        await model.load()
        model.text = ComposerText("see ")
        model.selection = NSRange(location: 4, length: 0)
        model.addWords("this")
        #expect(model.text == ComposerText("see this") && model.items.isEmpty)
        model.addWords(String(repeating: "a line\n", count: 600))
        await until("the tile is there") { model.items.first?.state == .waiting }
        #expect(model.items.first?.kind == .pastedText && model.items.first?.detail == "601 lines")
        #expect(model.text == ComposerText("see this"))
        model.addQuote("I would switch them too")
        await until("the quote is there") { model.items.count == 2 && model.items.last?.state == .waiting }
        #expect(model.items.last?.kind == .quote)
    }

    // MARK: Sending

    private func writing(cache: GRDBChatCache = .inMemory()) async throws -> SessionModel {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: FixtureTransport(), cache: cache,
                                       isPersonal: false, now: Date.init)
        let workspace = owner.workspace(FixtureTransport.writableID)
        await scope.workspaces.openWorkspace(workspace)
        await scope.workspaces.loadAgentOptions(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: "chat-1")))
        store.sender.live = .working
        await store.sender.load()
        return SessionModel(store: store, scope: scope)
    }

    enum UploadTap: CaseIterable { case send, resume, retryMessage, retryTurn, retryTile }

    @Test(arguments: UploadTap.allCases)
    func aTapInTheChatClearsAnExpiredUploadPause(_ tap: UploadTap) async throws {
        let session = try await writing(), sender = session.store.sender, composer = session.composer
        await composer.load()
        session.scope.chats.connectivity(online: false)
        try await sender.send("first", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        composer.uploadTaskEnded(active: false)
        try #require(composer.uploadsPaused)
        switch tap {
        case .send:
            composer.text = ComposerText("second")
            session.send()
        case .resume: await sender.resume()
        case .retryMessage: await sender.retry(id)
        case .retryTurn:
            try await sender.tryAgain(continuing: false, original: "retry", options: SendOptions())
        case .retryTile:
            composer.show(ComposerText("retry"), [item("one", .failed)])
            composer.retry("one")
        }
        #expect(!composer.uploadsPaused)
    }

    @Test func sendKeepsWhatWasThereWhenTappedWhileAFileUploads() async throws {
        let session = try await writing(), store = session.store, composer = store.composer
        composer.show(ComposerText("one"), [item("one", .uploading(sent: 2))])
        store.sender.preamble = .saved("First context\n")
        let picked = try #require(session.sendOptions)
        session.send()
        try #require(composer.isLeaving && store.sender.queue.entries.isEmpty)

        composer.text = ComposerText("one more")
        #expect(composer.hold(item("two", .preparing)))
        composer.place(item("two", .uploaded(path: "a/two.png", absolutePath: "/w/a/two.png")))
        session.choose(.model("claude-sonnet-5-5"))
        session.choose(.mode("plan"))
        session.choose(.effort("high"))
        store.sender.preamble = .saved("Later context\n")
        composer.place(item("one"))
        // Clearing the field only promises that the upload is durable. Its request is built in the drain.
        await until("the file is in the saved request") {
            !composer.isLeaving && store.sender.queue.entries.first?.needsFiles == false
        }
        let sent = try #require(store.sender.queue.entries.first)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: sent.body)
        #expect(sent.text == "one")
        #expect(sent.attachments == ["one.png"])
        #expect(request.agentId == picked.agent)
        #expect(request.model == picked.model)
        #expect(request.permissionMode == picked.permissionMode)
        #expect(request.effort == picked.effort)
        #expect(request.bubble?.retryText?.hasPrefix("First context\n") == true)
        #expect(composer.text == ComposerText(" more") && composer.items.map(\.id) == ["two"])
        #expect(store.sender.preamble == .saved("Later context\n"))
        session.send()
        await until("both queued") { !composer.isLeaving }
        #expect(store.sender.queue.entries.map(\.text) == ["one", "more"])
        let next = try #require(store.sender.queue.entries.last)
        let second = try JSONDecoder().decode(CloudPromptRequest.self, from: next.body)
        #expect(next.attachments == ["two.png"] && second.model == "claude-sonnet-5-5" && second.effort == "high")
        #expect(second.permissionMode == .plan && second.bubble?.retryText?.hasPrefix("Later context\n") == true)
    }

    @Test func anotherAgentStartsAnotherChatDuringTheFirstUpload() async throws {
        let first = try await writing()
        var selected: ChatCacheKey?
        let model = SessionModel(store: first.store, scope: first.scope, select: { selected = $0 })
        model.composer.show(ComposerText("first"), [item("one", .preparing)])
        model.send()
        #expect(model.store.savedAgent == "claude")
        model.choose(.agent("codex"))
        let other = try #require(selected)
        #expect(other != model.key && model.scope.chats.store(for: other)?.picked?.agent == "codex")
        model.composer.place(item("one"))
        await until("queued") { !model.composer.isLeaving }
        #expect(model.sendOptions?.agent == .claude)
        let firstRequest = try #require(model.store.sender.queue.entries.first)
        #expect(try JSONDecoder().decode(CloudPromptRequest.self, from: firstRequest.body).agentId == .claude)
    }

    @Test func aStopWhilePhotosIsFetchingCannotBeMissed() async throws {
        let session = try await writing(), sender = session.store.sender, field = session.composer
        let server = try #require(session.store.transport as? FixtureTransport)
        await server.stopsAt("0.1.0")
        await field.load()
        await session.store.loadQueue()
        try #require(field.hold(ComposerIntake.waiting("one", name: "Photo.jpg", type: .jpeg)))
        field.text = ComposerText("look")
        session.send()
        await server.stopsAt("0.2.0")
        await session.store.loadQueue()
        try await field.files.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        field.place(item("one", .waiting))
        await field.settled()
        await sender.posting?.value
        #expect(sender.queue.pausedAfterStop)
        #expect(sender.queue.head?.expectedStopCount == "0.1.0")
        #expect(await server.sentAttachments.isEmpty)
    }

    @Test func retryWritesTheOriginalPastedBytesAlongsideTheCurrentWords() async throws {
        let session = try await writing(), field = session.composer
        await field.load()
        let bytes = Data(String(repeating: "a line\n", count: 700).utf8)
        var tile = ComposerItem(id: "paste", kind: .pastedText, name: "Paste.txt", detail: "700 lines",
                                mimeType: "text/plain", size: bytes.count)
        try #require(field.hold(tile))
        tile.file = tile.id
        tile.state = .waiting
        let desk = session.desk
        field.keepBytes(tile, bytes)
        let trouble = try #require(desk.trouble)
        #expect(trouble.kind == .notSaved)
        #expect(session.store.sender.queue.entries.isEmpty)
        field.text = ComposerText("new words")
        session.desk.act(.tryAgain, on: trouble)
        await until("the paste was saved") { session.store.sender.queue.entries.count == 1 }
        let file = try await field.files.open(tile.id, in: session.key)
        #expect(try file.read(at: 0, count: bytes.count) == bytes)
        #expect(session.store.sender.queue.entries.first?.text == "new words")
        #expect(session.store.sender.queue.entries.first?.upload?.items.first?.id == tile.id)
    }

    @Test func anOlderServerCanWakeOnceForAFile() async throws {
        let session = try await writing(), field = session.composer
        await field.load()
        var starts = 0
        field.isAsleep = { true }
        field.wake = { starts += 1 }
        field.show(ComposerText("look"), [item("one", .waiting)], waits: ["one": .workspace])
        session.send()
        await field.settled()
        await session.store.sender.posting?.value
        #expect(starts == 1)
        #expect(!session.store.sender.queue.pausedAfterStop)
    }

    @Test func closingAnUnlistedChatHoldsTheFollowUpToo() async throws {
        let cache = GRDBChatCache.inMemory(), session = try await writing(cache: cache)
        let sender = session.store.sender, field = session.composer
        sender.pathOnline = false
        await field.load()
        try await field.files.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        field.show(ComposerText("first"), [item("one", .waiting)])
        session.send()
        await field.settled()
        try await sender.send("second", options: SendOptions())
        try await sender.keepFilesOnClose()
        await sender.savesSettled()
        let saved = try await cache.sendQueue(session.key)
        #expect(saved.entries.isEmpty || saved.pausedAfterStop)
        let next = try await writing(cache: cache)
        await next.composer.load()
        next.store.sender.live = nil
        await next.store.sender.connectivityReturned()
        #expect(next.store.sender.queue.delivered == nil)
        #expect(next.store.sender.queue.entries.map(\.text) == ["first", "second"])
        #expect(next.store.sender.queue.entries.first?.upload?.items.map(\.id) == ["one"])
        #expect(next.store.sender.queue.pausedAfterStop)
    }

    @Test func anotherDevicesAgentChangeLeavesACompleteReplacementRequest() async throws {
        let session = try await writing(), field = session.composer, sender = session.store.sender
        await field.load()
        field.show(ComposerText("look"), [item("one", .waiting)])
        session.send()
        await field.settled()
        sender.chatAgent = { "codex" }
        field.place(item("one"))
        await until("the agent changed") { sender.queue.head?.reason == ChatSendQueue.missingAgent }
        let row = try #require(sender.queue.head)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: row.body)
        #expect(request.bubble?.attachments?.map(\.name) == ["one.png"])
        #expect(request.bubble?.retryText == "look")
        #expect(session.desk.replacement(for: row.id) != nil)
    }

    @Test func anUploadDoesNotWakeTheWorkspaceTwiceAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory(), first = try await writing(cache: cache)
        let server = try #require(first.store.transport as? FixtureTransport)
        await server.stopsAt("0.0.0")
        await first.store.loadQueue()
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: "one", in: first.key)
        var starts = 0
        await first.composer.load()
        first.composer.isAsleep = { true }
        first.composer.wake = { starts += 1 }
        first.composer.show(ComposerText("look"), [item("one", .waiting)], waits: ["one": .workspace])
        first.send()
        await until("one start") { starts == 1 }
        await first.composer.settled()
        await first.store.sender.savesSettled()
        await server.stopsAt("0.1.0")

        let next = ChatStore(key: first.key, cache: cache, transport: server, metadata: { _ in nil })
        next.composer.isAsleep = { true }
        next.composer.wake = { starts += 1 }
        await next.sender.load()
        await next.sender.connectivityReturned()
        await until("the second sleep needs a tap") { next.sender.queue.pausedAfterStop }
        #expect(starts == 1)
        #expect(await server.sentAttachments.isEmpty)
        await next.sender.resume()
        await until("a tap allows one more start") { starts == 2 }
    }

    @Test func twoUploadsAndALaterDraftKeepTheirOrderAcrossRelaunch() async throws {
        let cache = GRDBChatCache.inMemory()
        let first = try await writing(cache: cache)
        await first.composer.load()
        for name in ["one", "two", "three"] {
            try await cache.attachments.write(Data([1, 2, 3, 4]), as: name, in: first.key)
        }
        first.store.sender.pathOnline = false
        first.composer.show(ComposerText("first"), [item("two", .waiting), item("one", .waiting)])
        first.send()
        await first.composer.settled()
        try #require(first.composer.isEmpty && !first.composer.isLeaving)
        let firstID = try #require(first.desk.messages.first?.id)
        let saved = try await cache.sendQueue(first.key)
        #expect(saved.stopIDs == [firstID])
        #expect(first.desk.queue?.wait == .connection)
        first.composer.show(ComposerText("second"), [item("three", .waiting)])
        first.send()
        await first.composer.settled()
        try #require(first.composer.isEmpty && first.desk.messages.count == 2)
        let ids = first.desk.messages.map(\.id)
        first.composer.text = ComposerText("later")
        await first.composer.settled()
        await first.store.sender.savesSettled()
        let other = ChatCacheKey.Account(environment: "fixture", accountID: UUID().uuidString.lowercased())
        #expect(try await cache.chatsWithSends(other).isEmpty)

        let next = try await writing(cache: cache), sender = next.store.sender
        await next.scope.chats.restoreDrafts()
        await next.composer.load()
        #expect(next.composer.text.copied == "later" && next.composer.items.isEmpty)
        #expect(next.desk.messages.map(\.id) == ids)
        #expect(next.desk.messages.map(\.attachments) == [["two.png", "one.png"], ["three.png"]])
        for name in ["one", "two", "three"] { _ = try await cache.attachments.open(name, in: next.key) }

        // A later file finishes first. The earlier message must still own the first post.
        next.composer.place(item("three"))
        next.composer.place(item("one"))
        sender.live = nil
        await sender.drain()
        #expect(sender.queue.delivered == nil)
        next.composer.place(item("two"))
        await until("first receipt") { sender.queue.delivered?.id == firstID }
        await sender.connectivityReturned()
        let server = try #require(next.store.transport as? FixtureTransport)
        #expect(await server.sentAttachments == [["two.png", "one.png"]])
        #expect(next.desk.messages.map(\.id) == [ids[1]])
        #expect(next.composer.text.copied == "later")
    }

    @Test func aFailedUploadKeepsItsFilesAndLetsTheNextMessageGo() async throws {
        let session = try await writing(), composer = session.composer, sender = session.store.sender
        await composer.load()
        try await composer.files.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        composer.show(ComposerText("first"), [item("one", .uploading(sent: 2))])
        session.send()
        await composer.settled()
        try #require(composer.isEmpty)
        let id = try #require(session.desk.messages.first?.id)
        composer.text = ComposerText("second")
        session.send()
        await until("both wait") { session.desk.messages.count == 2 }
        composer.place(item("one", .failed))
        sender.live = nil
        await until("only the second message went") { sender.queue.delivered?.text == "second" }
        #expect(session.desk.messages.map(\.id) == [id])
        #expect(session.desk.queue?.isBad == true)
        session.desk.act(.edit(id))
        await until("the failed message can be fixed") { composer.items.first?.id == "one" }
        #expect(composer.text.copied == "first")
        _ = try await composer.files.open("one", in: session.key)
    }

    @Test func closingAChatKeepsAnUploadAsADraftAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory(), session = try await writing(cache: cache)
        await session.workspaces.loadSessions(in: session.workspace)
        let composer = session.composer
        await composer.load()
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        session.store.sender.live = nil
        composer.show(ComposerText("unfinished"), [item("one", .uploading(sent: 2))])
        session.send()
        await composer.settled()
        await session.closeNow(session.listedChat)
        await composer.settled()
        await session.store.sender.savesSettled()
        #expect(try await cache.sendQueue(session.key).stopIDs.isEmpty)
        let next = try await writing(cache: cache)
        await next.composer.load()
        #expect(!next.composer.isLeaving && next.desk.messages.isEmpty)
        #expect(next.composer.text.copied == "unfinished")
        #expect(next.composer.items.map(\.id) == ["one"])
    }

    @Test func aPhotoStillBeingFetchedWaitsForItsLocalCopy() async throws {
        let session = try await writing(), composer = session.composer
        await composer.load()
        composer.text = ComposerText("look")
        let tile = ComposerIntake.waiting("one", name: "Photo.jpg", type: .jpeg)
        try #require(composer.hold(tile))
        session.send()
        await composer.settled()
        #expect(session.store.sender.queue.entries.isEmpty && composer.text.copied == "look")
        try await composer.files.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        composer.place(item("one", .waiting))
        await until("the local copy can now wait in the queue") { composer.isEmpty && session.desk.messages.count == 1 }
        #expect(session.desk.messages.first?.attachments == ["one.png"])
    }

    @Test func anUploadResumesInTheSameQueueAfterRelaunch() async throws {
        let cache = GRDBChatCache.inMemory()
        let session = try await writing(cache: cache), composer = session.composer
        await composer.load()
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        composer.show(ComposerText("send me"), [item("one", .uploading(sent: 2))])
        session.choose(.mode("plan"))
        session.store.sender.preamble = .saved("Saved context\n")
        session.send()
        await composer.settled()
        let next = try await writing(cache: cache)
        await next.composer.load()
        #expect(next.composer.isEmpty && !next.composer.isLeaving)
        let id = try #require(next.desk.messages.first?.id)
        next.composer.place(item("one"))
        await until("ready to post") { next.store.sender.queue.entries.first?.attachments == ["one.png"] &&
            next.store.sender.queue.entries.first?.body.isEmpty == false }
        #expect(next.store.sender.queue.entries.first?.id == id)
        #expect(next.store.sender.queue.entries.map(\.text) == ["send me"])
        let sent = try #require(next.store.sender.queue.entries.first)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: sent.body)
        #expect(request.permissionMode == .plan && request.bubble?.retryText?.hasPrefix("Saved context\n") == true)
        #expect(sent.attachments == ["one.png"])
    }

    @Test func relaunchHoldsTheOriginalUntilItsEditFinishes() async throws {
        let cache = GRDBChatCache.inMemory()
        let session = try await writing(cache: cache), sender = session.store.sender, composer = session.composer
        await composer.load()
        try await sender.send("original", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        let original = try #require(sender.edit(id))
        composer.text = ComposerText("unsent")
        session.edit(queued: id, original)
        await until("editing") { composer.text.copied == "original" }
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: "one", in: session.key)
        composer.show(ComposerText("changed"), [item("one", .uploading(sent: 2))])
        session.send()
        await composer.settled()
        let next = try await writing(cache: cache), restored = next.store.sender
        try #require(restored.editing == id && next.composer.isLeaving)
        #expect(next.editing?.message == .queued(id: id))
        #expect(next.composer.text.copied == "changed" && next.composer.items.map(\.id) == ["one"])
        next.composer.place(item("one"))
        await until("changed") { !next.composer.isLeaving }
        #expect(restored.queue.entries.map(\.id) == [id] && restored.queue.entries.first?.text == "changed")
        #expect(restored.queue.entries.first?.attachments == ["one.png"])
        #expect(next.composer.text.copied == "unsent" && next.editing == nil)
    }

    @Test(arguments: [true, false])
    func anInterruptedEditStaysHeldUntilSavedOrDiscarded(remove: Bool) async throws {
        let cache = GRDBChatCache.inMemory()
        let first = try await writing(cache: cache), sender = first.store.sender, composer = first.composer
        await composer.load()
        try await sender.send("original", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        composer.text = ComposerText("unsent")
        first.edit(queued: id, try #require(sender.edit(id)))
        await until("editing") { composer.text.copied == "original" }
        try await cache.attachments.write(Data([1, 2, 3, 4]), as: "one", in: first.key)
        composer.show(ComposerText("changed"), [item("one", .uploading(sent: 2))])
        first.send()
        try #require(composer.isLeaving)
        if remove { composer.remove("one") } else { composer.place(item("one", .failed)) }
        await until("stopped") { !composer.isLeaving }
        await composer.settled()

        let next = try await writing(cache: cache)
        try #require(next.store.sender.editing == id && next.editing?.message == .queued(id: id))
        #expect(!next.composer.isLeaving && next.composer.text.copied == "changed")
        #expect(remove ? next.composer.items.isEmpty : next.composer.hasFailed)
        next.composer.text = ComposerText("changed again")
        await next.composer.settled()

        let last = try await writing(cache: cache)
        try #require(last.store.sender.editing == id && last.composer.text.copied == "changed again")
        if remove { last.send() } else { last.stopEditing() }
        await until("released") { last.store.sender.editing == nil && !last.composer.isLeaving }
        await last.composer.settled()
        #expect(last.composer.text.copied == "unsent")
        let queue = try await cache.sendQueue(first.key)
        #expect(queue.upload == nil && queue.entries.first?.id == id)
        #expect(queue.entries.first?.text == (remove ? "changed again" : "original"))
    }

    @Test func aRestoredUploadWakesTheWorkspaceBeforeTheScreenOpens() async throws {
        let bridge = WorkspaceBridge { throw CloudRefusal(status: 409, code: "cloud_workspace_not_running") }
        let composer = ComposerModel(key: key(), files: files, bridge: bridge)
        try await files.write(Data([1, 2, 3, 4]), as: "one", in: key())
        let upload = WaitingUpload(target: .message, text: ComposerText("look"), items: [item("one", .waiting)],
                                   agent: .claude, model: nil, effort: nil, permissionMode: nil, preamble: nil)
        var starts = 0
        composer.wake = { starts += 1 }
        await composer.recover(upload, editing: false)
        #expect(starts == 0)
        composer.send(upload: upload) { try self.post.take($0) }
        await until("the restored send wakes the workspace") { starts == 1 }
        #expect(composer.isLeaving && post.sent.isEmpty)
        composer.invalidate()
        await bridge.close()
    }

    @Test func returnWhileUploadingNeitherCancelsNorPassesTheFirstMessage() async throws {
        let session = try await writing(), composer = session.composer, sender = session.store.sender
        composer.show(ComposerText("one"), [item("one", .preparing)])
        session.send()
        composer.text = ComposerText("one two")
        session.send()
        #expect(composer.isLeaving && sender.queue.entries.isEmpty)
        composer.place(item("one"))
        await until("first queued") { !composer.isLeaving }
        #expect(sender.queue.entries.map(\.text) == ["one"] && composer.text.copied == " two")
        session.send()
        await until("next queued") { !composer.isLeaving }
        #expect(sender.queue.entries.map(\.text) == ["one", "two"])
    }

    @Test func leavingTheChatDoesNotLoseASendOrPickUpLaterContext() async throws {
        var screen: SessionModel? = try await writing()
        let store = try #require(screen?.store)
        store.composer.show(ComposerText("first"), [item("one", .preparing)])
        screen?.send()
        screen = nil
        store.sender.preamble = .saved("For later\n")
        store.composer.place(item("one"))
        await until("sent in its own chat") { !store.composer.isLeaving }
        let entry = try #require(store.sender.queue.entries.first)
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: entry.body)
        #expect(entry.text == "first" && request.bubble?.retryText?.contains("For later") != true)
        #expect(store.sender.preamble == .saved("For later\n"))
    }

    @Test func anotherPhoneChoosingADifferentAgentLeavesTheDraftHere() async throws {
        let session = try await writing(), composer = session.composer
        await session.workspaces.loadSessions(in: session.workspace)
        composer.show(ComposerText("one"), [item("one", .preparing)])
        try #require(session.sendOptions?.agent == .claude)
        session.send()
        let chats = #"{"chats":[{"id":"chat-1","agentId":"codex"}],"chatDeletions":[]}"#
        session.workspaces.sessions(in: session.workspace)?.retain(try JSONDecoder().decode(CloudChatListResult.self, from: Data(chats.utf8)))
        try #require(session.store.savedAgent == "codex")
        composer.place(item("one"))
        await until("stopped") { !composer.isLeaving }
        #expect(session.store.sender.queue.entries.isEmpty)
        #expect(composer.text.copied == "one" && composer.items.count == 1)
    }

    @Test(arguments: [true, false])
    func movingAnEditToAnotherAgentKeepsOnlyTheFilesAtSave(replace: Bool) async throws {
        let first = try await writing()
        var opened: ChatCacheKey?
        let session = SessionModel(store: first.store, scope: first.scope, select: { opened = $0 })
        let field = session.composer, sender = session.store.sender
        await field.load()
        session.scope.chats.connectivity(online: false)
        try await field.files.write(Data("old!".utf8), as: "one", in: session.key)
        field.show(ComposerText("original"), [item("one")])
        session.send()
        await until("saved") { !field.isLeaving && !sender.queue.entries.isEmpty }
        let id = try #require(sender.queue.entries.first?.id)
        session.edit(queued: id, try #require(sender.edit(id)))
        try #require(field.items.first?.id == "one")
        field.remove("one")
        field.text = ComposerText("changed")
        if replace {
            try await field.files.write(Data("new!".utf8), as: "two", in: session.key)
            try #require(field.hold(item("two", .uploaded(path: "a/two.png", absolutePath: "/w/a/two.png"))))
        }
        session.choose(.agent("codex"))
        try #require(session.sendOptions?.agent == .codex)
        session.send()
        await until("opened the new chat") { opened != nil && !field.isLeaving }
        let next = try #require(opened.flatMap { session.scope.chats.store(for: $0) })
        let moved = try #require(next.sender.queue.entries.first)
        #expect(sender.queue.entries.isEmpty)
        #expect(moved.id == id && moved.text == "changed")
        #expect(moved.attachments == (replace ? ["two.png"] : []))
        #expect((moved.upload?.items.map(\.id) ?? []) == (replace ? ["two"] : []))
        let other = SessionModel(store: next, scope: session.scope)
        other.edit(queued: id, try #require(next.sender.edit(id)))
        await until("editing in the new chat") { other.composer.text.copied == "changed" }
        #expect(other.composer.items.map(\.id) == (replace ? ["two"] : []))
        #expect((try? await next.composer.files.open("one", in: next.key)) == nil)
        if replace {
            try await field.files.delete("two", in: session.key)
            let copy = try await next.composer.files.open("two", in: next.key)
            #expect(try copy.read(at: 0, count: 4) == Data("new!".utf8))
            #expect(moved.upload?.agent == .codex)
        }
    }

    @Test func anEditKeepsItsPlaceAndLeavesLaterWordsWithTheDraft() async throws {
        let session = try await writing(), sender = session.store.sender, composer = session.composer
        try await sender.send("before", options: SendOptions())
        try await sender.send("original", options: SendOptions())
        try await sender.send("after", options: SendOptions())
        let id = try #require(sender.queue.entries.first { $0.text == "original" }?.id)
        let original = try #require(sender.edit(id))
        composer.text = ComposerText("draft")
        session.edit(queued: id, original)
        await until("editing") { composer.text.copied == "original" }
        composer.show(ComposerText("changed"), [item("one", .preparing)])
        session.send()
        session.choose(.agent("codex"))
        let reopened = SessionModel(store: session.store, scope: session.scope)
        composer.text = ComposerText("changed later")
        #expect(composer.hold(item("two")))
        composer.place(item("one"))
        await until("saved") { !composer.isLeaving }
        #expect(sender.queue.entries.map(\.text) == ["before", "changed", "after"])
        let edit = try #require(sender.queue.entries.first { $0.id == id })
        let request = try JSONDecoder().decode(CloudPromptRequest.self, from: edit.body)
        #expect(edit.attachments == ["one.png"] && request.agentId == .claude)
        #expect(session.editing == nil && composer.text.copied == "draft later" && composer.items.map(\.id) == ["two"])
        #expect(reopened.editing == nil)
        reopened.send()
        await until("a new message") { !composer.isLeaving }
        #expect(sender.queue.entries.map(\.text) == ["before", "changed", "after", "draft later"])
    }

    @Test func laterTilesCannotDelayOrReorderASend() async {
        let model = model()
        model.show(ComposerText("look"), [item("one", .preparing), item("two")])
        model.send { try self.post.take($0) }
        model.move("two", to: 0)
        #expect(model.hold(item("later", .failed)))
        model.place(item("one"))
        await until("first ready") { !model.isLeaving }
        #expect(post.sent.first?.names == ["one.png", "two.png"] && model.items.map(\.id) == ["later"])
    }

    @Test func onlyAttachmentsThatCanTravelCountAsMessageContent() async {
        let model = model()
        await model.load()
        let rejected = [item("large", .tooLarge), item("blocked", .notAllowed), item("missing", .notFound)]
        model.show(ComposerText(), rejected)
        #expect(!model.isEmpty && !model.hasMessageContent && !model.canSend)
        model.show(ComposerText(), rejected + [item("one")])
        #expect(model.hasMessageContent && model.canSend)
        model.send { try self.post.take($0) }
        await until("the picture went alone") { !model.isLeaving && self.post.sent.count == 1 }
        #expect(post.sent.first?.names == ["one.png"])
        #expect(model.items == rejected && !model.hasMessageContent)
    }

    @Test func aMessageGoesAndLeavesTheFieldEmpty() async {
        let model = model()
        await model.load()
        #expect(!model.canSend)
        model.text = ComposerText([.words("change "), .pill(pill)])
        model.show(model.text, [item("one"), item("big", .tooLarge)])
        #expect(model.canSend)
        model.send { try self.post.take($0) }
        await until("it went") { !model.isLeaving && self.post.sent.count == 1 }
        #expect(post.sent.first?.names == ["one.png"])
        #expect(model.text.isBlank)
        // The one that couldn't go stays for you to see.
        #expect(model.items.map(\.id) == ["big"] && !model.canSend)
    }

    /// Typed on right after Send, or something else instead of it.
    @Test(arguments: [("one", "onetwo", "two"), ("one", "one", ""), ("one", "two", "two"), ("one", "on", "on")])
    func whatYouWriteMeanwhileIsTheNextMessage(first: String, meanwhile: String, next: String) async {
        let model = model()
        await model.load()
        model.text = ComposerText(first)
        model.send { content in
            model.text = ComposerText(meanwhile)
            try self.post.take(content)
        }
        await until("it went") { !model.isLeaving }
        #expect(post.sent.map(\.text) == [first] && model.text == ComposerText(next))
    }

    @Test func whatYouSelectedMeanwhileStaysSelected() async {
        let model = model()
        await model.load()
        model.text = ComposerText("one")
        model.send { content in
            model.text = ComposerText("one two three")
            model.selection = NSRange(location: 4, length: 3)
            try self.post.take(content)
        }
        await until("it went") { !model.isLeaving }
        #expect(model.text == ComposerText(" two three") && model.selection == NSRange(location: 1, length: 3))
    }

    /// The chat puts back what stood in the field as soon as the change is away. It may begin with the same words.
    @Test(arguments: ["one more", "one", ""])
    func aChangedMessageLeavesWhatYouWroteBefore(draft: String) async {
        let model = model()
        await model.load()
        model.text = ComposerText(draft)
        model.beginEditing("a waiting message")
        model.text = ComposerText("one")
        model.send { content in
            try self.post.take(content)
            model.endEditing()
        }
        await until("it went") { !model.isLeaving }
        #expect(post.sent.map(\.text) == ["one"] && model.text == ComposerText(draft))
    }

    @Test func aMessageThatCannotGoStays() async {
        let model = model()
        await model.load()
        for (error, words) in [(SendError.tooLarge, "This message is too long to send."),
                               (.gone, "This message was already sent."),
                               (.notSaved, "Couldn’t save this message. Try again.")] {
            post.error = error
            model.text = ComposerText("one")
            model.send { try self.post.take($0) }
            await until("it was refused") { !model.isLeaving }
            #expect(model.text == ComposerText("one") && model.note == .words(words))
        }
    }

    @Test func itWaitsForItsFilesAndASecondTapStopsThat() async {
        let model = model()
        model.show(ComposerText("look"), [item("one", .uploading(sent: 2))])
        model.send { try self.post.take($0) }
        #expect(model.isLeaving && post.sent.isEmpty)
        model.send { try self.post.take($0) }
        #expect(!model.isLeaving)
        // Removing one of its files must not send a different message.
        model.send { try self.post.take($0) }
        model.remove("one")
        await until("stopped") { !model.isLeaving }
        #expect(post.sent.isEmpty && model.text.copied == "look")
    }

    @Test(arguments: [ComposerItem.State.notFound, .failed])
    func aFileThatFailsAfterSendKeepsTheMessageHere(_ failure: ComposerItem.State) async {
        let model = model()
        model.show(ComposerText("look"), [item("one", .preparing)])
        model.send { try self.post.take($0) }
        #expect(model.isLeaving && post.sent.isEmpty)
        model.place(item("one", failure))
        await until("stopped") { !model.isLeaving }
        #expect(post.sent.isEmpty && model.text.copied == "look" && model.items.map(\.id) == ["one"])
    }

    @Test func restartingDuringAnUploadRestoresADraftWithoutSendingIt() async throws {
        let first = model()
        await first.load()
        try await files.write(Data([1, 2, 3, 4]), as: "one", in: first.key)
        first.show(ComposerText("look"), [item("one", .uploading(sent: 2))])
        first.send { try self.post.take($0) }
        await first.settled()
        first.invalidate()
        let next = model()
        await next.load()
        #expect(next.text.copied == "look" && next.items.map(\.id) == ["one"])
        #expect(!next.isLeaving && post.sent.isEmpty)
    }

    @Test func aFailedFileHoldsTheMessageBack() {
        let model = model()
        model.show(ComposerText("look"), [item("one", .failed)])
        #expect(model.hasFailed && !model.canSend)
        model.send { try self.post.take($0) }
        #expect(!model.isLeaving)
    }

    /// Adding a file never starts a sleeping workspace. Sending one does.
    @Test func onlySendingWakesTheWorkspace() async {
        let model = model()
        var starts = 0
        model.isAsleep = { true }
        model.wake = {
            starts += 1
            throw URLError(.timedOut)
        }
        model.show(ComposerText("look"), [item("one", .waiting)], waits: ["one": .workspace])
        #expect(starts == 0)
        model.send { try self.post.take($0) }
        await until("it says that it didn't start") { !model.isLeaving }
        #expect(starts == 1 && model.note == .words("The workspace didn’t start. Try again."))
        #expect(model.items.count == 1 && post.sent.isEmpty)
    }

    // MARK: Changing a waiting message

    @Test func whatYouWroteComesBackAfterAChange() async throws {
        let model = model()
        await model.load()
        model.text = ComposerText("my own words")
        await model.settled()
        let message = ComposerMessage(ComposerText([.words("change "), .pill(pill)]), items: [item("one")])
        await model.beginEditing(CloudPromptRequest(chatId: "chat", userMessageId: "queued", agentId: .claude,
                                                    prompt: message.prompt, startedAt: 0, bubble: message.bubble))
        #expect(model.isChanging && model.items.map(\.id) == ["one"])
        #expect(model.text.copied.contains("ActivityLead.swift"))
        model.text = ComposerText("changed")
        await model.settled()
        // The saved draft is still what you wrote before.
        #expect(try await files.draft(key())?.text == ComposerText("my own words"))
        model.endEditing()
        #expect(!model.isChanging && model.text == ComposerText("my own words") && model.items.isEmpty)
    }

    @Test func aPhotoReadWhileYouChangeAWaitingMessageIsThereAfterwards() async {
        let model = model()
        await model.load()
        #expect(model.hold(item("one", .preparing)))
        model.beginEditing("a waiting message")
        model.place(item("one"))
        #expect(model.items.isEmpty)
        model.endEditing()
        #expect(model.items == [item("one")])
    }

    @Test func whatYouWroteForANewWorkspaceStandsBehindYourWords() async throws {
        let model = model()
        await model.load()
        model.text = ComposerText("older")
        let notes = PromptAttachment(id: "notes", name: "notes.txt", content: .text("notes"))
        model.add("newer", [DraftAttachment(id: "photo", name: "Photo", state: .preparing),
                            DraftAttachment(id: "notes", name: "notes.txt", state: .ready(notes)),
                            DraftAttachment(id: "film", name: "film.mov", state: .unsupported)])
        // Each has its place at once, so the message can't go without one.
        #expect(model.text == ComposerText("older\n\nnewer") && model.items.map(\.id) == ["photo", "notes", "film"])
        await until("the text lies on this iPhone") { model.items[1].file == "notes" }
        #expect(model.items[0].state == .preparing && model.items[2].state == .notAllowed)
        let url = try #require(model.url(of: model.items[1]))
        #expect(try String(contentsOf: url, encoding: .utf8) == "notes")
        // The photo couldn't be read: it says so and doesn't hold the message back.
        model.arrived(DraftAttachment(id: "photo", name: "Photo", state: .failed))
        #expect(model.items[0].state == .notFound && model.canSend)
        model.add(spoken: " and more ")
        #expect(model.text == ComposerText("older\n\nnewer and more"))
    }

    @Test func aMessageThatDidNotGoStandsBeforeYourWords() async {
        let model = model()
        await model.load()
        model.text = ComposerText("newer")
        model.restore("older", [])
        #expect(model.text == ComposerText("older\n\nnewer"))
    }

    @Test func anotherAgentTakesTheHandedOverFileThatCouldNotBeWritten() async throws {
        let old = model(), new = model("new")
        await old.load()
        old.add("go on", [DraftAttachment(id: "notes", name: "Notes", state: .preparing)])
        await old.settled()
        let target = try #require(files.url("notes", in: old.key))
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: false)
        await old.finishImport(PromptAttachment(id: "notes", name: "notes.txt", content: .text("original")))
        try FileManager.default.removeItem(at: target)
        await new.takeOver(old)
        #expect(old.isEmpty && new.text.string == "go on")
        try #require(new.items.map(\.id) == ["notes"])
        new.send { _ in Issue.record("Send was cancelled") }
        new.stopWaiting()
        await until("the file is saved in the new chat") { new.items.first?.file == "notes" }
        let copy = try #require(files.url("notes", in: new.key))
        #expect(try Data(contentsOf: copy) == Data("original".utf8))
    }

    @Test(arguments: [true, false])
    func aHandedOverFileCannotRetryTheVisibleEdit(alreadyEditing: Bool) async throws {
        let session = try await writing(), field = session.composer, sender = session.store.sender
        let desk = session.desk
        await field.load()
        try await sender.send("original", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        field.add("draft", [DraftAttachment(id: "notes", name: "Notes", state: .preparing)])
        await field.settled()
        let target = try #require(field.files.url("notes", in: field.key))
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: false)
        let notes = PromptAttachment(id: "notes", name: "notes.txt", content: .text("original"))
        if !alreadyEditing {
            await field.finishImport(notes)
            try #require(desk.trouble?.kind == .notSaved)
        }
        session.edit(queued: id, try #require(sender.edit(id)))
        await until("editing") { field.text.string == "original" }
        field.text = ComposerText("unrelated edit")
        if alreadyEditing { await field.finishImport(notes) }
        if let trouble = desk.trouble, trouble.kind == .notSaved { desk.act(.tryAgain, on: trouble) }
        #expect(!field.isLeaving)
        await field.settled()
        #expect(sender.queue.entries.first?.text == "original")
        #expect(field.isChanging && field.text.string == "unrelated edit" && field.items.isEmpty)
        try FileManager.default.removeItem(at: target)
        session.stopEditing()
        #expect(field.text.string == "draft")
        field.send { _ in Issue.record("Send was cancelled") }
        field.stopWaiting()
        await until("the original draft can retry") { field.items.first?.file == "notes" }
        #expect(try Data(contentsOf: target) == Data("original".utf8))
    }

    @Test func anotherAgentsChatTakesEverythingAlong() async throws {
        let old = model(), new = model("new")
        await old.load()
        old.text = ComposerText("go on")
        #expect(old.hold(item("one", .preparing)))
        try await files.write(Data("four".utf8), as: "one", in: key())
        old.place(item("one", .waiting))
        await new.takeOver(old)
        #expect(old.isEmpty)
        #expect(new.text == ComposerText("go on") && new.items.map(\.id) == ["one"])
        let copy = try #require(files.url("one", in: key("new")))
        #expect(try Data(contentsOf: copy) == Data("four".utf8))
    }

    @Test func anEndedChatKeepsNothing() async {
        let model = model()
        await model.load()
        model.text = ComposerText("words")
        #expect(model.hold(item("one", .preparing)))
        model.invalidate()
        #expect(model.isEmpty && !model.hold(item("two", .preparing)))
        model.send { try self.post.take($0) }
        #expect(!model.isLeaving)
    }
}
