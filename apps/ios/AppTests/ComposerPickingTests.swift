import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Synchronization
import Testing
import ZerosCore
@testable import Zeros

/// Stands in for the workspace and the server. What it has no answer for fails.
private actor Desk {
    private var answers: [String: String] = [:]
    private(set) var requests: [String] = []
    private var isHeld = false

    func answer(_ op: String, _ json: String?) { answers[op] = json }
    /// Requests wait for as long as it holds them.
    func hold(_ isHeld: Bool) { self.isHeld = isHeld }

    func ask(_ op: String) async throws -> Data {
        requests.append(op)
        while isHeld { try await Task.sleep(for: .milliseconds(1)) }
        guard let answer = answers[op] else { throw URLError(.timedOut) }
        return Data(answer.utf8)
    }
}

@MainActor struct ComposerPickingTests {
    private let desk = Desk()

    private static let files = #"""
    {"files":["Mac/desktop/src/renderer/shared/puzzle/index.ts","Mac/desktop/src/renderer/shared/ui/puzzle-motion.ts",
    "apps/ios/Tests/puzzle-vectors.json","apps/ios/App/Design/PuzzleGlyph.swift","README.md"]}
    """#
    private static let skills = #"""
    {"skills":[{"id":"zeros-ui","name":"zeros-ui","description":"Zeros design system"},
    {"id":"zeros-workspaces","name":"zeros-workspaces","description":"Local and Cloud workspaces"}]}
    """#

    private func picking(agent: String = "claude", live: [SlashCommand] = [], updates: (() -> [SlashCommand])? = nil,
                         now: @escaping @Sendable () -> ContinuousClock.Instant = { .now }, asleep: @escaping () -> Bool = { false }) throws -> ComposerPicking {
        let document = #"""
        {"id":"44444444-4444-4444-8444-444444444444",
         "organizationId":"22222222-2222-4222-8222-222222222222","name":"w","repository":"example/zeros","branch":"b",
         "baseBranch":"main","state":"ready","createdAt":"2026-01-01T00:00:00.000Z",
         "updatedAt":"2026-01-01T00:00:00.000Z","placement":"cloud","version":2,
         "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,
                         "agents":["claude"]}}
        """#
        let loader = ComposerListLoader(
            api: try #require(URL(string: "https://api.example.com")),
            workspace: try JSONDecoder().decode(CloudWorkspaceDocument.self, from: Data(document.utf8)),
            live: { [desk] op, _, _ in try JSONDecoder().decode(CloudJSONValue.self, from: await desk.ask(op)) },
            fetch: { [desk] request in try await desk.ask(request.httpMethod ?? "GET") }, now: now)
        return ComposerPicking(loader: loader, agent: { agent }, live: updates ?? { live }, repository: nil, asleep: asleep)
    }

    /// Types the words into an empty field, with the cursor at their end.
    @discardableResult
    private func type(_ words: String, _ picking: ComposerPicking) -> ComposerText {
        let text = ComposerText(words)
        picking.follow(text, cursor: words.utf16.count)
        return text
    }

    private func until(_ what: Comment, _ isSo: () -> Bool) async throws {
        for _ in 0..<5_000 {
            if isSo() { return }
            try await Task.sleep(for: .milliseconds(1))
        }
        Issue.record(what)
    }

    private func names(_ picking: ComposerPicking) -> [String] {
        picking.rows.map { row in
            switch row {
            case .path(let path): path.pill.label
            case .command(let command): command.name
            case .pullRequest(let pullRequest): "#\(pullRequest.number)"
            }
        }
    }

    // MARK: What is in it

    @Test(arguments: [false, true])
    func wakeDropsDeletedFilesEvenWhenTheReadFails(_ fails: Bool) async throws {
        final class Workspace { var asleep = false }
        let workspace = Workspace()
        final class Clock: Sendable { let time = Mutex(ContinuousClock.now) }
        let clock = Clock()
        let picking = try picking(now: { clock.time.withLock { $0 } }, asleep: { workspace.asleep })
        await desk.answer("file.tree", #"{"files":["Gone.swift"]}"#)
        type("@", picking)
        try await until("first file") { self.names(picking) == ["Gone.swift"] }
        workspace.asleep = true
        picking.retry()
        #expect(picking.rows.isEmpty)
        if fails { clock.time.withLock { $0 += .seconds(60) } }
        await desk.answer("file.tree", fails ? nil : #"{"files":["Current.swift"]}"#)
        workspace.asleep = false
        picking.retry()
        try await until("a fresh answer or a failure") { !picking.rows.isEmpty || picking.state == .failed }
        #expect(picking.state == .failed || names(picking) == ["Current.swift"])
        #expect((picking.state == .failed) == fails)
        #expect(await desk.requests == ["file.tree", "file.tree"])
    }

    @Test func asleepTypingStaysOnThePhoneUntilStart() async throws {
        final class Workspace { var asleep = true }
        let workspace = Workspace()
        let picking = try picking(asleep: { workspace.asleep })
        type("/co", picking)
        #expect(picking.isOpen && names(picking).contains("compact"))
        type("@", picking)
        type("@puz", picking)
        #expect(picking.isOpen && picking.rows.isEmpty)
        #expect(await desk.requests.isEmpty)

        await desk.answer("file.tree", Self.files)
        workspace.asleep = false
        picking.retry()
        try await until("files after Start") { !picking.rows.isEmpty }
        #expect(await desk.requests == ["file.tree"])
    }

    @Test func theBestMatchIsTheLowestAndIsSelected() async throws {
        await desk.answer("file.tree", Self.files)
        let picking = try picking()
        type("change @puz", picking)
        #expect(!picking.isOpen)
        try await until("rows") { picking.isOpen && !picking.rows.isEmpty }
        let best = PathRanking.mentions(PathRanking.entries(files: [
            "Mac/desktop/src/renderer/shared/puzzle/index.ts", "Mac/desktop/src/renderer/shared/ui/puzzle-motion.ts",
            "apps/ios/Tests/puzzle-vectors.json", "apps/ios/App/Design/PuzzleGlyph.swift", "README.md",
        ]), query: "puz").map(\.pill.label)
        #expect(names(picking) == best.reversed())
        #expect(picking.selected == picking.rows.last)
        #expect(names(picking).last == "puzzle-vectors.json" && names(picking).contains("puzzle/"))
    }

    @Test func restingLinesShowOnlyWhileNothingIsKnown() async throws {
        await desk.answer("file.tree", Self.files)
        await desk.hold(true)
        let picking = try picking()
        type("@", picking)
        try await until("open") { picking.isOpen }
        #expect(picking.state == .loading)
        await desk.hold(false)
        try await until("rows") { picking.rows.count > 1 }

        // The old rows stay while the workspace looks for something it hasn't told about yet.
        await desk.hold(true)
        let before = picking.rows
        type("@nowhere", picking)
        for _ in 0..<30 {
            #expect(picking.rows == before)
            try await Task.sleep(for: .milliseconds(1))
        }
        await desk.hold(false)
        try await until("empty") { picking.state == .empty([]) }

        // Opened again, it starts with what the phone knows.
        await desk.hold(true)
        type("", picking)
        #expect(!picking.isOpen)
        type("@", picking)
        try await until("open") { picking.isOpen }
        #expect(picking.rows == before)
        await desk.hold(false)
    }

    @Test func aSpaceClosesItAndTheWordsStayWords() async throws {
        await desk.answer("file.tree", #"{"files":[]}"#)
        let picking = try picking()
        type("change @puzzel", picking)
        try await until("empty") { picking.isOpen && picking.state == .empty([]) }
        type("change @puzzel ", picking)
        #expect(!picking.isOpen)
        type("me@example", picking)
        #expect(!picking.isOpen)
    }

    @Test func aFailureCanBeTriedAgain() async throws {
        let picking = try picking()
        type("#", picking)
        try await until("failed") { picking.isOpen && picking.state == .failed }
        await desk.answer("GET", #"{"pullRequests":[{"number":1611,"title":"Icons in the menu","isDraft":false}]}"#)
        picking.retry()
        #expect(picking.isOpen && picking.state == .loading)
        try await until("rows") { names(picking) == ["#1611"] }
    }

    @Test func openPullRequestsStandBelowTheMergedOnes() async throws {
        await desk.answer("GET", #"""
        {"pullRequests":[{"number":1611,"title":"Icons in the menu","isDraft":false},
        {"number":1604,"title":"Bottom bar on iPad","isDraft":true},{"number":7,"title":"Old","isDraft":false}]}
        """#)
        await desk.answer("POST", #"{"result":[{"number":1620,"title":"Icons on Home","state":"merged"}]}"#)
        let picking = try picking()
        type("take the icons from #16", picking)
        try await until("rows") { names(picking) == ["#1620", "#1604", "#1611"] }
        type("take the icons from #icons", picking)
        #expect(names(picking) == ["#1620", "#1611"])
    }

    @Test func commandsAndSkillsNarrowTogether() async throws {
        await desk.answer("skills.list", Self.skills)
        let picking = try picking(live: [SlashCommand(name: "cost", description: "What this chat has used")])
        type("/co", picking)
        try await until("rows") { names(picking) == ["pr-comments", "cost", "context", "compact"] }
        type("/zer", picking)
        #expect(names(picking) == ["zeros-workspaces", "zeros-ui"])
        type("/zeros-none", picking)
        #expect(picking.isOpen && picking.state == .empty([]))
        type("", picking)
        type("/vi", picking)
        try await until("commands and skills") { names(picking) == ["security-review", "review", "visualize"] }
        #expect(picking.selected?.id == "skill:visualize")
        picking.move(-1)
        let row = try #require(picking.selected)
        #expect(row.id == "command:review")
        #expect(picking.choose(row, in: ComposerText("/vi"))?.edit.text.sent == "/review ")
    }

    @Test func listensBeforeReadingSkillsAndStopsWhenTheListCloses() async throws {
        let picking = try picking()
        await desk.answer("skills.list", Self.skills)
        await desk.hold(true)
        let (events, updates) = AsyncStream<Void>.makeStream()
        var stopped = false
        picking.listenForCommands = {
            #expect(await self.desk.requests.isEmpty)
            return Task {
                for await _ in events {}
                stopped = true
            }
        }
        defer { updates.finish() }
        type("/co", picking)
        try await until("loading") { picking.isOpen }
        await desk.hold(false)
        try await until("commands") { picking.rows.count == 3 }
        #expect(!stopped)
        picking.close()
        try await until("stopped listening") { stopped }
    }

    @Test func liveCommandsRefreshAnOpenListWithoutLosingTheSelection() async throws {
        final class Run { var commands: [SlashCommand] = [] }
        let run = Run()
        await desk.answer("skills.list", Self.skills)
        let picking = try picking(updates: { run.commands })
        type("/co", picking)
        try await until("built-ins") { picking.rows.count == 3 }
        picking.move(-1)
        run.commands = [SlashCommand(name: "cost", description: "What this chat has used")]
        picking.refreshCommands()
        #expect(names(picking) == ["pr-comments", "cost", "context", "compact"])
        #expect(picking.selected?.id == "command:context")
        picking.move(-1)
        #expect(picking.selected?.id == "command:cost")
        run.commands = []
        picking.refreshCommands()
        #expect(names(picking) == ["pr-comments", "context", "compact"])
        #expect(picking.selected?.id == "command:compact")
        #expect(await desk.requests == ["skills.list"])
    }

    @Test func skillsCannotCrowdOutCommands() async throws {
        let skills = (1...50).map { ["id": String(format: "co-a%02d", $0)] }
        await desk.answer("skills.list", String(decoding: try JSONEncoder().encode(["skills": skills]), as: UTF8.self))
        let picking = try picking()
        type("/co", picking)
        try await until("all matches") { !picking.rows.isEmpty }
        #expect(picking.rows.count == 53)
        #expect(names(picking).contains("compact") && names(picking).contains("context"))
        #expect(picking.selected?.id == "skill:co-a01")
    }

    @Test func providerAndDestructiveCommandsWaitForSend() async throws {
        await desk.answer("skills.list", Self.skills)
        let picking = try picking(live: [SlashCommand(name: "fast", description: "")])
        for command in ["compact", "fast", "clear"] {
            let text = type("please /" + command, picking)
            try await until("selected") { picking.selected?.id == "command:" + command }
            let row = try #require(picking.selected)
            let choice = try #require(picking.choose(row, in: text))
            #expect(choice.action == nil)
            #expect(choice.edit.text.sent == "please /" + command + " ")
        }
    }

    @Test func failedSkillsCanRetryWithMatchingCommands() async throws {
        let picking = try picking()
        type("/rev", picking)
        try await until("retry with commands") { picking.skillsFailed }
        #expect(names(picking) == ["security-review", "review"])
        await desk.answer("skills.list", #"{"skills":[{"id":"review-timing"}]}"#)
        picking.retry()
        try await until("all results") { names(picking) == ["security-review", "review-timing", "review"] }
        #expect(!picking.skillsFailed)
    }

    @Test func commandsAreThereWhenTheSkillsCannotLoad() async throws {
        let picking = try picking()
        type("/co", picking)
        try await until("rows") { names(picking) == ["pr-comments", "context", "compact"] }
        type("/absent", picking)
        #expect(picking.state == .failed)
        type("/co", picking)
        #expect(names(picking) == ["pr-comments", "context", "compact"])
        type("/zer", picking)
        #expect(picking.state == .failed)
        await desk.answer("skills.list", Self.skills)
        picking.retry()
        try await until("rows") { names(picking) == ["zeros-workspaces", "zeros-ui"] }
    }

    // MARK: A real keyboard

    @Test func theArrowsGoRoundAndTypingGoesBackToTheBest() async throws {
        await desk.answer("skills.list", Self.skills)
        let picking = try picking()
        type("/co", picking)
        try await until("rows") { picking.rows.count == 3 }
        picking.move(-1)
        #expect(picking.selected == picking.rows[1])
        picking.move(1)
        #expect(picking.selected == picking.rows.last)
        picking.move(1)
        #expect(picking.selected == picking.rows.first)
        type("/com", picking)
        #expect(picking.selected == picking.rows.last && picking.rows.count == 2)
    }

    @Test func closedItStaysClosedUntilTheSignIsTypedAgain() async throws {
        await desk.answer("file.tree", Self.files)
        let picking = try picking()
        type("see @", picking)
        try await until("rows") { !picking.rows.isEmpty }
        let row = try #require(picking.rows.last)
        picking.close()
        #expect(!picking.isOpen && picking.choose(row, in: ComposerText("see @")) == nil)

        /// Lets a list open, if it is going to.
        func settle() async throws { try await Task.sleep(for: .milliseconds(30)) }
        type("see @puz", picking)
        try await settle()
        #expect(!picking.isOpen)
        // Written before it, away from it and back: it is still the same one.
        picking.follow(ComposerText("please see @puz"), cursor: 7)
        type("please see @puz", picking)
        try await settle()
        #expect(!picking.isOpen)
        type("please see ", picking)
        type("please see @", picking)
        try await until("open again") { picking.isOpen }
    }

    // MARK: Choosing

    @Test func aFileBecomesAPillWithASpaceBehindIt() async throws {
        await desk.answer("file.tree", Self.files)
        let picking = try picking()
        let words = "change @glyph and rest"
        picking.follow(ComposerText(words), cursor: 13)
        try await until("rows") { names(picking) == ["PuzzleGlyph.swift"] }
        let choice = try #require(picking.choose(picking.rows[0], in: ComposerText(words)))
        #expect(choice.edit.text.sent == "change `apps/ios/App/Design/PuzzleGlyph.swift` and rest")
        #expect(choice.edit.cursor == 9 && choice.action == nil)
        picking.follow(choice.edit.text, cursor: choice.edit.cursor)
        #expect(!picking.isOpen)
    }

    @Test func aCommandStandsInTheFieldOrActsAtOnce() async throws {
        await desk.answer("skills.list", Self.skills)
        let live = [SlashCommand(name: "plan", description: "")]
        let picking = try picking(live: live)

        func choice(_ words: String, _ name: String) async throws -> ComposerPicking.Choice? {
            type("", picking)
            let text = type(words, picking)
            try await until("rows") { picking.isOpen && !picking.rows.isEmpty }
            let row = try #require(picking.rows.first { $0.id == name })
            return picking.choose(row, in: text)
        }

        let compact = try #require(try await choice("/co", "command:compact"))
        #expect(compact.edit.text.sent == "/compact " && compact.action == nil)
        #expect(SlashCommands.action(sending: compact.edit.text, agent: "claude") == .compact)
        #expect(try await choice("/compact", "command:compact") == compact)
        // The rest of what the app does itself is done at once, and the typed letters go.
        #expect(try await choice("fix it /pl", "command:plan")
                == .init(edit: .init(text: ComposerText("fix it "), cursor: 7), action: .plan))
        let review = try #require(try await choice("/rev", "command:review"))
        #expect(review.edit.text.pills == [ComposerPill(kind: .command, value: "review")] && review.action == nil)
        let skill = try #require(try await choice("/zeros-ui", "skill:zeros-ui"))
        #expect(skill.edit.text.pills == [ComposerPill(kind: .skill, value: "zeros-ui")] && skill.edit.cursor == 2)
    }

    // MARK: The + menu

    @Test func theMenuTypesTheSignWhereItOpensAList() async throws {
        await desk.answer("file.tree", Self.files)
        await desk.answer("skills.list", Self.skills)
        let picking = try picking()
        func words(_ list: ComposerText.Mention.List, _ words: String, at cursor: Int? = nil) -> String {
            let edit = picking.start(list, in: ComposerText(words), cursor: cursor ?? words.utf16.count)
            #expect(edit.text.mention(at: edit.cursor)?.list == list, "\(words)")
            return edit.text.string
        }
        #expect(words(.files, "") == "@")
        #expect(words(.files, "change ") == "change @")
        #expect(words(.files, "change") == "change @")
        #expect(words(.files, "(") == "(@")
        #expect(words(.pullRequests, "(") == "( #")
        #expect(words(.commands, "fix it") == "fix it /")
        #expect(words(.commands, "fix it", at: 4) == "fix /it")
        #expect(words(.pullRequests, "see @puz") == "see @puz #")
        #expect(words(.files, "/co") == "/co @")

        // A sign that stands there already, and whose list was closed, opens it again.
        type("see @", picking)
        picking.close()
        #expect(words(.files, "see @") == "see @")
        try await until("open") { picking.isOpen && picking.list == .files }
    }
}
