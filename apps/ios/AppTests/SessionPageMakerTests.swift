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
        let tail: [Stored] = [.run("make format", id: "format"), .you("And tests", ["steeredTurnId": "start"]), .agent("Done.")]
        let files = changes(snapshot(tail, from: 40, opening: opening)).map(\.changed)
        #expect(files == [
            ChangedFile(repositoryPath: "src/B.swift", oldPath: "src/A.swift", kind: .renamed, additions: 6, deletions: 2),
            ChangedFile(repositoryPath: "C.swift", kind: .modified, additions: 3, deletions: 1)
        ])
        let maker = SessionPageMaker()
        let visible = await maker.make(snapshot(tail, from: 40, opening: opening), .init())
        #expect(visible.changes["format"]?.files.map(\.changed) == files)
        let next = snapshot([opening] + tail + [.you("Next")])
        #expect(changes(next).isEmpty)
        let continued = await maker.make(next, .init())
        #expect(continued.changes["format"]?.files.map(\.changed) == files)
    }

    @Test func loadingTheMissingStepsKeepsTheSummaryAccessibleUnderTheSameID() async {
        let opening = Stored.you("Format", id: "turn", ["turnSummary": ["files": [
            ["path": "a", "status": "modified", "additions": 1, "deletions": 0]
        ]]])
        let answer = Stored.agent("Done", id: "answer")
        let maker = SessionPageMaker()
        let tail = await maker.make(snapshot([answer], from: 2, opening: opening), .init())
        let full = await maker.make(snapshot([opening, .run("format"), answer]), .init())
        #expect(tail.items.map(\.id) == ["turn", "work-turn", "answer"])
        #expect(full.items.map(\.id) == tail.items.map(\.id))
        #expect(full.work("turn")?.steps.map(\.id) == ["m1"])
        #expect(full.changes["turn"]?.spoken == "Edited 1 file, 1 line added")
    }

    @Test func aFollowUpKeepsEarlierEditsOnTheFinalGroupOfItsOwnTurn() async {
        let maker = SessionPageMaker()
        let opening = Stored.you("Rename", id: "start")
        let tail: [Stored] = [.you("Also check", id: "follow", ["steeredTurnId": "start"]),
                              .edit("b", id: "last"), .agent("Done", id: "done")]
        let partial = await maker.make(snapshot(tail, from: 5, opening: opening), .init())
        #expect(partial.changes.isEmpty)
        let earlier: [Stored] = [.you("Earlier"), .edit("other", id: "other"), .agent("OK")]
        let full = snapshot(earlier + [opening, .edit("a", id: "first")] + tail)
        #expect(changes(full).map(\.path) == ["a", "b"])
        let page = await maker.make(full, .init())
        #expect(page.changes["other"]?.files.map(\.path) == ["other"])
        #expect(page.changes["first"] == nil)
        #expect(page.changes["last"]?.files.map(\.path) == ["a", "b"])
        #expect(page.items.suffix(3).map(\.id) == partial.items.suffix(3).map(\.id))
        let empty = Stored.you("Rename", id: "start", ["turnSummary": ["files": []]])
        let recorded = await maker.make(snapshot([empty, .edit("a")] + tail), .init())
        #expect(recorded.changes.isEmpty)
    }

    @Test func aPartialTurnWithoutRecordedFilesCannotProvideTotals() async {
        let opening = Stored.you("Change both", id: "start")
        let tail: [Stored] = [.edit("b", id: "last"), .agent("Done")]
        let maker = SessionPageMaker()
        let partial = await maker.make(snapshot(tail, from: 10, opening: opening), .init())
        #expect(partial.changes.isEmpty)
        let full = await maker.make(snapshot([opening, .edit("a")] + tail), .init())
        #expect(full.changes["last"]?.files.map(\.path) == ["a", "b"])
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

    @Test func aTerminalErrorKeepsTheFilesInStepsBeforeTheAnswer() async {
        let opening = Stored.you("Test it", id: "start", ["turnSummary": ["status": "failed", "files": [
            ["path": "actual.swift", "status": "added", "additions": 3, "deletions": 0]
        ]]])
        let page = await SessionPageMaker().make(snapshot([opening, .agent("Added it.", ["phase": "final_answer"]),
            .init(kind: "error_notice", fields: ["severity": "error", "message": "Tests failed", "recoverable": false])]), .init())
        let rows = SessionTimelineRow.all(page.items, changes: page.changes, outgoing: [])
        #expect(rows.map(\.id) == ["start", "work-start", "m1"])
        #expect(rows.first { $0.id == "work-start" }?.changes?.files.map(\.path) == ["actual.swift"])
        #expect(SessionTimelineRow.all(page.items, outgoing: []).map(\.id) == ["start", "m1"])
    }

    @Test func oneTotalPerFinishedTurnEvenWhenWorkSplits() async {
        let first = Stored.you("Format", id: "format", ["turnSummary": ["files": [
            ["path": "a", "status": "modified", "additions": 9, "deletions": 3],
            ["path": "b", "status": "added", "additions": 2, "deletions": 0]
        ]]])
        let second = Stored.you("Check", id: "check", ["turnSummary": ["files": [
            ["path": "c", "status": "deleted", "additions": 0, "deletions": 1]
        ]]])
        let read = snapshot([first, .read("a"), .agent("Formatting"), .run("format"), .agent("Done"),
                             second, .agent("Checked")])
        let maker = SessionPageMaker()
        let page = await maker.make(read, .init())
        let rows = SessionTimelineRow.all(page.items, changes: page.changes, outgoing: [])
        #expect(rows.filter { $0.changes != nil }.map(\.id) == ["work-m3", "work-check"])
        #expect(page.changes["m3"]?.added == 11 && page.changes["m3"]?.removed == 3)
        #expect(page.changes["check"]?.files.map(\.path) == ["c"])
        #expect(rows.filter(\.showsFooter).map(\.id) == ["m6"])
        let running = await maker.make(read, .init(working: true))
        #expect(running.changes["check"] == nil)
        #expect(SessionTimelineRow.all(running.items, outgoing: []).filter(\.showsFooter).map(\.id) == ["m4"])
    }

    @Test func unknownLineCountsDoNotBecomeZeroOrPartialTotals() async {
        let page = await SessionPageMaker().make(snapshot([.you("Change both"), .edit("a"),
            .tool("Edit", "edit", ["file_path": "b"]), .agent("Done")]), .init())
        let counts = page.changes["m1"]
        #expect(counts?.files.count == 2)
        #expect(counts?.added == nil && counts?.removed == nil)
        #expect(counts?.spoken == "Edited 2 files")
    }

    @Test func aFileWithoutLineCountsStillBelongsToTheRecordedTurn() async {
        let opening = Stored.you("Update the icon", id: "turn", ["turnSummary": ["files": [
            ["path": "icon.png", "status": "modified"],
            ["path": "view.swift", "status": "modified", "additions": 2, "deletions": 1]
        ]]])
        let page = await SessionPageMaker().make(snapshot([opening, .agent("Done")]), .init())
        let totals = page.changes["turn"]
        #expect(totals?.spoken == "Edited 2 files")
        #expect(totals?.files.first?.path == "icon.png")
        #expect(totals?.files.first?.changed.additions == nil)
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

    @Test func stoppingReplacesOnlyTheRunningCompactionUntilTheWorkerSettles() async {
        let chat = SessionChat(settings: SessionChatSettings(defaults: Self.defaults())), source = Source()
        let following = Task { await chat.follow { source.value } }
        defer { following.cancel() }
        let earlier = Stored.tool("Compact", "compaction", id: "earlier")
        let current = Stored.tool("Compact", "compaction", status: "in_progress", id: "current")
        let rows: [Stored] = [.you("Read"), earlier, .you("Continue"), current]
        let running = snapshot(rows)
        func lines() -> [SessionLine] {
            chat.page?.items.compactMap { if case .line(let line) = $0 { line } else { nil } } ?? []
        }
        source.value = SessionPageSource(snapshot: running, inputs: .init(working: true))
        #expect(await settles { lines().last?.working == true })
        #expect(chat.page?.live == nil)
        source.value = SessionPageSource(snapshot: running, inputs: .init(working: true, stopping: true))
        #expect(await settles { chat.page?.live?.text == "Stopping…" })
        #expect(chat.page?.live?.waits == true)
        #expect(lines().map(\.id) == ["earlier"])
        #expect(lines().map(\.working) == [false])

        // History can finish the compaction before the worker reports idle.
        let finished = snapshot(Array(rows.dropLast()) + [.tool("Compact", "compaction", id: "current")], revision: 2)
        source.value = SessionPageSource(snapshot: finished, inputs: .init(working: true, stopping: true))
        #expect(await settles { lines().last?.text == "Context compacted" && lines().count == 2 })
        #expect(chat.page?.live?.text == "Stopping…")
        source.value = SessionPageSource(snapshot: finished, inputs: .init())
        #expect(await settles { chat.page?.live == nil })
        #expect(lines().map(\.id) == ["earlier", "current"])
        #expect(lines().map(\.working) == [false, false])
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
