import Foundation
import Observation
import Testing
import ZerosCore
@testable import Zeros

/// The page is made away from the screen, once for each change, and only what changed is read again.
@MainActor
struct SessionPageMakerTests {
    private typealias Script = SessionRowsScript
    private typealias Stored = SessionRowsScript.Stored

    /// As the server sends it.
    private func read<Row: Decodable>(_ row: Stored, _ index: Int, at time: Int) -> Row? {
        let fields: Script.Fields = ["index": .integer(Int64(index)), "msgId": .string(row.id ?? "m\(index)"), "kind": .string(row.kind),
                                     "payload": .string(Script.json(row.fields)), "createdAt": .integer(Int64(time))]
        return try? JSONDecoder().decode(Row.self, from: Data(Script.json(fields).utf8))
    }

    private func snapshot(_ stored: [Stored], from first: Int = 0, revision: Int = 1, opening: Stored? = nil) -> TranscriptSnapshot {
        var rows: [Int: CloudIndexedMessage] = [:], openings: [Int: CloudMessageRow] = [:]
        for (index, row) in stored.enumerated() {
            rows[first + index] = read(row, first + index, at: Script.start + index * 1_000)
        }
        if let opening { openings[first] = read(opening, first, at: Script.start - 60_000) }
        return TranscriptSnapshot(revision: revision, messageCount: first + stored.count, rows: rows, historyState: nil, turnOpenings: openings)
    }

    private func changes(_ snapshot: TranscriptSnapshot) -> [TurnChange] {
        let key = ChatCacheKey(environment: "fixture", accountID: "a", organizationID: "o", workspaceID: "w", chatID: "c")
        return TranscriptPage(read: .init(key: key, generation: UUID(), snapshot: snapshot)).changes
    }

    @Test func recordedFilesFollowTheOpeningAcrossASteer() async {
        let opening = Stored.you("Format it", id: "start", ["turnSummary": ["files": [
            ["path": "src/B.swift", "oldPath": "src/A.swift", "status": "renamed", "additions": 6, "deletions": 2],
            ["path": "C.swift", "status": "modified", "additions": 3, "deletions": 1]
        ]]])
        let tail: [Stored] = [.run("make format"), .you("And tests", ["steeredTurnId": "start"]), .agent("Done.")]
        let files = changes(snapshot(tail, from: 40, opening: opening)).map(\.changed)
        #expect(files == [
            ChangedFile(repositoryPath: "src/B.swift", oldPath: "src/A.swift", kind: .renamed, additions: 6, deletions: 2),
            ChangedFile(repositoryPath: "C.swift", kind: .modified, additions: 3, deletions: 1)
        ])
        let maker = SessionPageMaker()
        let visible = await maker.make(snapshot(tail, from: 40, opening: opening), .init())
        #expect(visible.changes.map(\.changed) == files)
        let next = snapshot([opening] + tail + [.you("Next")])
        #expect(changes(next).isEmpty)
        #expect(await maker.make(next, .init()).changes.isEmpty)
    }

    @Test func aFollowUpCannotBorrowAnOlderTurnsFiles() async {
        let wrong = Stored.you("Earlier", id: "old", ["turnSummary": ["files": [
            ["path": "wrong.swift", "status": "modified", "additions": 4, "deletions": 3]
        ]]])
        let tail: [Stored] = [.you("Also this", id: "more", ["steeredTurnId": "start"]), .edit("guess.swift"), .agent("Done.")]
        for opening in [nil, wrong] {
            let read = snapshot(tail, from: 500, opening: opening)
            #expect(changes(read).isEmpty)
            #expect(await SessionPageMaker().make(read, .init()).changes.isEmpty)
        }
        let retained = snapshot([wrong] + tail)
        #expect(changes(retained).isEmpty)
        #expect(await SessionPageMaker().make(retained, .init()).changes.isEmpty)
    }

    @Test func aTerminalErrorKeepsTheFilesUnderTheAnswer() async {
        let opening = Stored.you("Test it", id: "start", ["turnSummary": ["status": "failed", "files": [
            ["path": "actual.swift", "status": "added", "additions": 3, "deletions": 0]
        ]]])
        let page = await SessionPageMaker().make(snapshot([opening, .agent("Added it.", ["phase": "final_answer"]),
            .init(kind: "error_notice", fields: ["severity": "error", "message": "Tests failed", "recoverable": false])]), .init())
        let rows = SessionTimelineRow.all(page.items, changes: page.changes, outgoing: [])
        #expect(rows.last?.changes.map(\.path) == ["actual.swift"])
    }

    @Test func anEmptyRecordWinsOverEdits() {
        let reverted: [Stored] = [.edit("row.swift"), .run("git restore row.swift"), .agent("Reverted.")]
        let recorded = Stored.you("Try it", ["turnSummary": ["files": []]])
        #expect(changes(snapshot([recorded] + reverted)).isEmpty)
        let legacy = changes(snapshot([recorded, .agent("Done."), .you("Again")] + reverted))
        #expect(legacy.map(\.path) == ["row.swift"])
    }

    @Test func olderHistoryDoesNotCreateASwitchAtThePageBoundary() async {
        let maker = SessionPageMaker()
        let first = Stored.you("Plan", id: "opening", ["turnSummary": ["agentId": "claude", "status": "completed",
            "run": ["model": "claude-opus-5-5"]]])
        let next = Stored.you("Build", id: "next", ["turnSummary": ["agentId": "claude", "status": "completed",
            "run": ["model": "claude-sonnet-5-6"]]])
        let tail: [Stored] = [.agent("Ready"), next, .agent("Done")]
        let partial = await maker.make(snapshot(tail, from: 50), .init())
        #expect(!Script.lines(partial).contains { $0.hasPrefix("line:") })
        let full = await maker.make(snapshot([first] + tail), .init())
        #expect(Script.lines(full).filter { $0.hasPrefix("line:") } == ["line: Now with Sonnet 5.6"])
        let same = Stored.you("Check", id: "last", next.fields)
        let page = await maker.make(snapshot([first] + tail + [same, .agent("Checked")], revision: 2), .init())
        let rows = SessionTimelineRow.all(page.items, turns: page.turns, outgoing: [])
        #expect(rows.filter { if case .line = $0.item { true } else { false } }.count == 1)
    }

    @Test func onlyWhatChangedIsReadAgain() async {
        let maker = SessionPageMaker()
        var stored: [Stored] = [.you("go"), .agent("One."), .read("a"), .agent("Two")]
        let first = await maker.make(snapshot(stored), .init(working: true))
        #expect(await maker.reads == 4)
        #expect(await maker.parses == 2)
        let same = await maker.make(snapshot(stored), .init(working: true))
        #expect(same == first)
        #expect(await maker.reads == 4)
        stored[3] = .agent("Two words")
        let next = await maker.make(snapshot(stored), .init(working: true))
        #expect(Script.lines(next).last == "writing: Two words")
        #expect(await maker.reads == 5)
        #expect(await maker.parses == 3)
        _ = await maker.make(snapshot(stored), .init(showsNotes: false))
        _ = await maker.make(snapshot(stored), .init(showsNotes: true))
        #expect(await maker.parses == 3)
    }

    @Test func aPageInTheMiddleOfATurnHasItsMessage() async {
        let opening = Stored.you("the long one", id: "opening", ["turnSummary": ["agentId": "claude", "endedAt": .integer(Int64(Script.start + 90_000))]])
        let page = await SessionPageMaker().make(snapshot([.read("a"), .agent("Done.")], from: 40, opening: opening), .init())
        #expect(Script.lines(page) == ["you: the long one", "work: Read 1 file", "answer: Done."])
        #expect(page.turns["opening"]?.agent == "claude")
        #expect(page.startsHere == false)
        let all = await SessionPageMaker().make(snapshot([opening, .read("a")], opening: opening), .init())
        #expect(all.items.map(\.id) == ["opening", "work-m1"])
        #expect(all.startsHere)
        #expect(await SessionPageMaker().make(snapshot([]), .init()).startsHere)
    }

    /// A phone is slower than this machine and faster than a debug build of it.
    @Test func aThousandRowsAreQuickWhenOneChanged() async {
        let output = String(repeating: "a line of a file that was read\n", count: 60)
        var stored: [Stored] = (0..<100).flatMap { turn -> [Stored] in
            [.you("message \(turn)"), .agent("First I look."), .read("a\(turn).swift"), .search("x"),
             .tool("Bash", "execute", ["command": "pnpm test", "description": "Run the tests"], output: .string(output)),
             .edit("a\(turn).swift"), .edit("b\(turn).swift"), .thought(), .run("pnpm lint"), .agent("Done with \(turn).")]
        }
        let maker = SessionPageMaker()
        let clock = ContinuousClock()
        _ = await maker.make(snapshot(stored), .init(working: true))
        var slowest = Duration.zero
        for turn in 0..<5 {
            stored[999] = .agent("Done, and this grows \(turn).")
            let changed = snapshot(stored, revision: turn + 2)
            slowest = await max(slowest, clock.measure { _ = await maker.make(changed, .init(working: true)) })
        }
        #expect(await maker.reads == 1_005)
        #expect(slowest < .milliseconds(250))
    }

    // MARK: Following a chat

    @Observable @MainActor
    final class Source {
        var value: SessionPageSource?
    }

    private func settles(_ holds: () -> Bool) async -> Bool {
        for _ in 0..<400 {
            if holds() { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return holds()
    }

    @Test func theChatFollowsItsStoreAndEndsWithTheNewest() async {
        let chat = SessionChat(settings: SessionChatSettings(defaults: Self.defaults())), source = Source()
        let following = Task { await chat.follow { source.value } }
        #expect(chat.page == nil)
        source.value = SessionPageSource(snapshot: snapshot([.you("go")]), inputs: .init())
        #expect(await settles { chat.page?.items.count == 1 })
        // Many changes at once end in the newest, whatever was made on the way.
        for count in 1...50 {
            source.value = SessionPageSource(snapshot: snapshot([.you("go")] + (0..<count).map { .agent("words \($0)") }, revision: count + 1), inputs: .init())
            if count % 7 == 0 { await Task.yield() }
        }
        #expect(await settles { chat.page?.items.count == 51 })
        following.cancel()
        await following.value
        source.value = SessionPageSource(snapshot: snapshot([.you("other")], revision: 99), inputs: .init())
        try? await Task.sleep(for: .milliseconds(30))
        #expect(chat.page?.items.count == 51)
    }

    // MARK: The setting

    private static func defaults() -> UserDefaults {
        let name = "session-page-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name) ?? .standard
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func theMessagesInBetweenStayAsYouLeftThem() {
        let defaults = Self.defaults()
        let chat = SessionChat(settings: SessionChatSettings(defaults: defaults))
        #expect(chat.showsNotes)
        chat.showsNotes = false
        #expect(SessionChatSettings(defaults: defaults).showsNotes == false)
        #expect(defaults.object(forKey: "session.inBetweenMessages") as? Bool == false)
    }
}
