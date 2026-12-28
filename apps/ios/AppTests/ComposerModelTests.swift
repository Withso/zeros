import Foundation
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
        // Taking the missing one away lets the message go.
        model.send { try self.post.take($0) }
        model.remove("one")
        await until("it went without it") { self.post.sent.count == 1 && !model.isLeaving }
        #expect(post.sent.first?.names == [])
    }

    @Test func aFileThatCannotGoDoesNotKeepTheMessage() async {
        let model = model()
        model.show(ComposerText("look"), [item("one", .preparing)])
        model.send { try self.post.take($0) }
        #expect(model.isLeaving && post.sent.isEmpty)
        model.place(item("one", .notFound))
        await until("it went without it") { self.post.sent.count == 1 && !model.isLeaving }
        #expect(post.sent.first?.names == [] && model.items.map(\.id) == ["one"])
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
