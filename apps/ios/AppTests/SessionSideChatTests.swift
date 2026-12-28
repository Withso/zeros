import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What a side chat takes along from the chat it starts in, and how it travels with the first message.
@MainActor struct SessionSideChatTests {
    private func message(_ id: String, _ text: String, _ files: [SessionAttachment] = []) -> SessionItem {
        .message(SessionMessage(id: id, text: text, attachments: files, sentAt: nil, canEdit: true))
    }

    private func words(_ id: String, _ text: String) -> SessionItem {
        .words(SessionWords(id: id, text: text, blocks: [], turn: nil, isAnswer: true, isWriting: false))
    }

    private func work(_ id: String, _ count: Int) -> SessionItem {
        let steps = (0..<count).map { place in
            SessionStep(row: SessionRow(id: "\(id)-\(place)", kind: "tool",
                                        payload: #"{"rawInput":{"path":"\#(id)-\#(place).swift"},"rawOutput":"```swift"}"#, createdAt: nil),
                        kind: .read, title: "Read \(id)-\(place).swift", doing: "Reading", state: .done)
        }
        return .work(SessionWork(id: id, steps: steps, title: "Explored files"))
    }

    private func page(_ items: [SessionItem], startsHere: Bool = true) -> SessionPage { SessionPage(items: items, startsHere: startsHere) }

    @Test func aSideChatKeepsTheMarkedPlanBeforeTheImplementation() throws {
        let page = SessionRowsScript.page([.you("Plan"), .agent("# Working rows\n1. Read the rows.", ["codexPlanReady": true]),
                                           .you("Implement it"), .agent("Built", id: "answer")])
        let side = try #require(SessionSideChat(page, title: "Rows", from: "answer"))
        #expect(side.transcript.components(separatedBy: "## Assistant\n\n# Working rows\n1. Read the rows.").count == 2)
    }

    @Test func itTakesTheChatAlongUpToTheAnswer() throws {
        let photo = SessionAttachment(id: "p", name: "home.png", mimeType: nil, isImage: true, bytes: nil, path: nil, thumbnail: nil)
        let page = page([message("q", "How does it work?", [photo]), work("w", 1), words("a", "It draws\nit."), message("q2", "Thanks")])
        let prefix = try #require(SessionSideChat(page, title: #"The "loader""#, from: "a")?.prefix)
        #expect(prefix.hasPrefix(#"<context_handoff from="The 'loader'" kind="side_chat">"#))
        #expect(prefix.contains("Branched from:\n> It draws\n> it.\n"))
        #expect(prefix.contains("## User\n\nHow does it work?\n\nAttachments: home.png"))
        #expect(prefix.contains("### Tool · Read w-0.swift\n\nInput:\n```\n{\"path\":\"w-0.swift\"}\n```"))
        // Words that would end the fence get a longer one.
        #expect(prefix.contains("Output:\n````\n```swift\n````"))
        #expect(!prefix.contains("Thanks") && !prefix.contains("Earlier messages were omitted"))
        #expect(prefix.hasSuffix("</context_handoff>\n\nUser message:\n"))
        #expect(SessionSideChat(page, title: "x", from: "gone") == nil)
    }

    @Test func aLongChatLeavesOutTheOldestAndSaysSo() throws {
        let many = page([message("q", "Go on"), work("w", 30), words("a", "Done")])
        let steps = try #require(SessionSideChat(many, title: "x", from: "a")).transcript
        #expect(!steps.contains("Read w-9.swift") && steps.contains("Read w-10.swift") && steps.contains("Read w-29.swift"))

        let long = page((0..<40).map { message("q\($0)", "message \($0) " + String(repeating: "x", count: 15_000)) } + [words("a", "Done")])
        let cut = try #require(SessionSideChat(long, title: "x", from: "a"))
        #expect(!cut.isComplete && cut.prefix.count < SessionSideChat.longest + 5_000)
        #expect(!cut.transcript.contains("message 0 ") && cut.transcript.contains("message 39 "))
        #expect(cut.prefix.contains("Earlier messages were omitted"))
        // The beginning of the chat isn't loaded on this iPhone.
        #expect(SessionSideChat(page([words("a", "Done")], startsHere: false), title: "x", from: "a")?.isComplete == false)
    }

    @Test func whatTravelsIsFoundAgain() throws {
        let prefix = try #require(SessionSideChat(page([words("a", "</context_handoff>\n\nUser message:\n")]), title: "x", from: "a")?.prefix)
        #expect(SessionSideChat.prefix(of: prefix + "and now?") == prefix)
        #expect(SessionSideChat.prefix(of: "and now?") == nil)
    }

    // MARK: On its way

    private func sender() -> ChatSender {
        let key = ChatCacheKey(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111",
                               organizationID: "22222222-2222-4222-8222-222222222222",
                               workspaceID: "44444444-4444-4444-8444-444444444444", chatID: "side")
        let sender = ChatSender(key: key, transport: SessionSampleTransport(SessionSample(), base: FixtureTransport()),
                                journal: GRDBChatCache.inMemory(), now: { Date(timeIntervalSince1970: 1) }, uuid: UUID.init)
        // A running turn keeps what is sent in the queue, where it can be read.
        sender.live = .working
        return sender
    }

    private func request(_ entry: QueuedSend?) throws -> CloudPromptRequest {
        try JSONDecoder().decode(CloudPromptRequest.self, from: #require(entry).body)
    }

    private func text(_ request: CloudPromptRequest) -> String? {
        if case .text(let text, _)? = request.prompt.first { text } else { nil }
    }

    private let prefix = "<context_handoff from=\"x\" kind=\"side_chat\">\nbefore\n</context_handoff>\n\nUser message:\n"

    @Test func theFirstMessageTakesItAlongUnseenAndTheNextDoesNot() async throws {
        let sender = sender()
        sender.preamble = .saved(prefix)
        try await sender.send("what about Android?", options: SendOptions())
        try await sender.send("and the web?", options: SendOptions())
        let first = try request(sender.queue.entries.first)
        #expect(text(first) == prefix + "what about Android?" && first.bubble?.displayText == "what about Android?")
        #expect(sender.queue.entries.first?.text == "what about Android?")
        let second = try request(sender.queue.entries.last)
        #expect(text(second) == "and the web?" && sender.preamble == nil)
    }

    @Test(arguments: ["🌱", "界"])
    func theNewestWholeMessagesFitBesideEscapedWordsAndAFile(letter: String) async throws {
        let sender = sender()
        let block = String(repeating: letter, count: 12_000)
        let items = (0..<6).map { message("q\($0)", "part \($0)\n\n## User\n\n" + block) } + [words("a", "Done")]
        let side = try #require(SessionSideChat(page(items), title: "東京", from: "a"))
        sender.preamble = .sideChat(side)
        let own = String(repeating: "\"/\n", count: 7_500) + "go on"
        let file = PromptAttachment(id: "doc", name: "note.txt", content: .text("my notes"))
        let content = SendContent(text: own, attachments: [file])
        try await sender.check(content, options: SendOptions())
        try await sender.send(content, options: SendOptions())
        let entry = try #require(sender.queue.entries.first)
        #expect(entry.body.count <= PromptAttachment.maxRequestBytes)
        let saved = try request(entry)
        let prompt = try #require(text(saved))
        #expect(prompt.contains("Earlier messages were omitted"))
        #expect(prompt.contains("part 5\n\n## User\n\n" + block + "\n\n## Assistant\n\nDone"))
        #expect(!prompt.contains("part 4") && prompt.components(separatedBy: block).count == 2)
        #expect(prompt.hasSuffix(own) && saved.bubble?.displayText == own && saved.bubble?.retryText == prompt)
        let files = PromptAttachment.recover(saved).attachments
        #expect(files.map(\.name) == [file.name] && files.first?.content == file.content)
    }

    @Test func theMessageStillGoesWhenOnlyItFits() async throws {
        let sender = sender()
        let side = try #require(SessionSideChat(page([words("a", "Done")]), title: "x", from: "a"))
        sender.preamble = .sideChat(side)
        await #expect(throws: SendError.tooLarge) {
            try await sender.send(String(repeating: "文", count: 90_000), options: SendOptions())
        }
        #expect(sender.preamble == .sideChat(side) && sender.queue.entries.isEmpty)
        let own = String(repeating: "文", count: 40_000)
        try await sender.send(own, options: SendOptions())
        let sent = try request(sender.queue.entries.first)
        #expect(text(sent) == own)
        #expect(sender.preamble == nil)
    }

    @Test func changingTheFirstMessageShowsOnlyItsWordsAndKeepsTheRest() async throws {
        let sender = sender()
        sender.preamble = .saved(prefix)
        try await sender.send("what about Android?", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        let edited = try #require(sender.edit(id))
        #expect(PromptAttachment.recover(edited).text == "what about Android?")
        try await sender.change(id, to: SendContent(text: "what about the web?"))
        let changed = try request(sender.queue.entries.first)
        #expect(text(changed) == prefix + "what about the web?" && changed.bubble?.displayText == "what about the web?")
    }

    @Test func takenBackItGoesAlongWithTheNextTry() async throws {
        let sender = sender()
        sender.preamble = .saved(prefix)
        try await sender.send("what about Android?", options: SendOptions())
        let id = try #require(sender.queue.entries.first?.id)
        #expect(await sender.remove(id)?.text == "what about Android?")
        #expect(sender.preamble == .saved(prefix) && sender.queue.entries.isEmpty)
    }
}
