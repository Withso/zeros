import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What stands in the chat, by the approved frames.
struct SessionPageTests {
    private typealias Script = SessionRowsScript
    private let ask = Script.Stored.you("use the Run stream for working rows", id: "ask")

    private func four(_ prefix: String = "") -> [Script.Stored] {
        ["RunStream", "PuzzleGlyph", "ActivityLead", "Shimmer"].map { .read("App/Design/\(prefix)\($0).swift") }
    }

    // MARK: Finished turns

    @Test func switchesJoinOnlyWhenAdjacentAndKeepTheirFirstIdentity() {
        let mode = Script.Stored(id: "access", kind: "mode_switch", fields: ["from": "plan", "to": "bypass"])
        let model = Script.Stored.tool("Switched to Sonnet 5.6", "model_switch", ["toModel": "claude-sonnet-5-6"])
        let compact = Script.Stored.tool("Compact", "compaction")
        let page = Script.page([ask, mode, model, compact])
        #expect(page.items[1].id == "access")
        #expect(Script.lines(page).dropFirst() == ["line: Full access, Sonnet 5.6", "line: Context compacted"])
        let separate = Script.page([ask, mode, .read("a"), model])
        #expect(Script.lines(separate).dropFirst() == ["line: Switched to Full access", "work: Read 1 file", "line: Now with Sonnet 5.6"])
    }

    @Test func approvalOnlyExplainsTheSwitchOutOfPlanMode() {
        let mode = Script.Stored(kind: "mode_switch", fields: ["from": "plan", "to": "bypass"])
        let model = Script.Stored.tool("Switched to Sonnet 5.6", "model_switch", ["toModel": "claude-sonnet-5-6"])
        let plan = Script.Stored.tool("ExitPlanMode", "other", ["plan": "Check it"])
        #expect(Script.lines(Script.page([ask, plan, mode, model])).dropFirst() == ["plan", "line: Now with Sonnet 5.6"])
        let rejected = Script.Stored.tool("ExitPlanMode", "other", ["plan": "Check it"], status: "failed")
        #expect(Script.lines(Script.page([ask, rejected, mode])).last == "line: Switched to Full access")
        let written = Script.Stored.agent("Check it", id: "proposal", ["codexPlanReady": true])
        let approved = Script.page([ask, written, mode]) { $0.approvedPlans = ["proposal"] }
        #expect(Script.lines(approved).last == "plan")
        #expect(Script.lines(Script.page([ask, written, mode])).last == "line: Switched to Full access")
        let other = Script.Stored(kind: "mode_switch", fields: ["from": "default", "to": "plan"])
        #expect(Script.lines(Script.page([ask, plan, other])).last == "line: Switched to Plan")
    }

    @Test("01: a question, one line for the work, and the answer") func finishedChat() {
        let page = Script.page([ask, .read("App/A.swift"), .read("App/B.swift"), .search("style: .agent"),
                                .tool("Glob", "search", ["pattern": "**/*.swift"]), .agent("It draws the same pattern.")])
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "work: Explored 4 files", "answer: It draws the same pattern."])
        #expect(page.live == nil)
        #expect(page.startsHere)
    }

    @Test("11, 20, 23, 43: the titles of groups") func groupTitles() {
        func title(_ steps: [Script.Stored]) -> String? {
            Script.page([ask] + steps + [.agent("Done.")]).items.compactMap { item in
                if case .work(let work) = item { work.title } else { nil }
            }.first
        }
        #expect(title([.read("a.swift"), .read("b.swift")]) == "Read 2 files")
        #expect(title([.read("a.swift")]) == "Read 1 file")
        #expect(title([.read("a.swift"), .read("a.swift")]) == "Read 1 file")
        #expect(title((1...6).map { .read("\($0).swift") }) == "Read 6 files")
        #expect(title([.read("a.png"), .read("b.jpg"), .read("c.png"), .read("sizes.md")]) == "Looked at 3 pictures, read 1 file")
        #expect(title([.edit("a.swift"), .run("pnpm test")]) == "Edited 1 file, ran 1 command")
        #expect(title([.edit("a.swift"), .edit("b.swift"), .run("pnpm test"), .run("pnpm lint")]) == "Edited 2 files, ran 2 commands")
        #expect(title([.read("a.swift"), .read("b.swift"), .search("x"), .edit("a.swift"), .edit("b.swift"), .run("pnpm test")])
            == "Explored 3 files, edited 2 files, ran 1 command")
        #expect(title([.search("x")]) == "Searched the files")
        #expect(title([.tool("WebSearch", "web_search", ["query": "run stream"]), .tool("Mystery", "other")]) == "Searched the web, used 1 tool")
        #expect(title([.thought(lasted: 8_200)]) == "Thought for 8s")
        #expect(title([.thought(lasted: 8_200), .read("a.swift")]) == "Read 1 file")
        #expect(title([.tool("TodoWrite", "other", ["todos": [["content": "One", "status": "pending"]]])]) == "Updated the task list")
    }

    @Test("35: a failed step is counted, and named beside the others") func failedCommand() {
        let page = Script.page([ask, .run("swift build", "Build the app"), .run("pnpm test:ios", "Run the iPhone tests"),
                                .run("pnpm lint apps/ios", "Check the code style", status: "failed"), .run("open a.png", "Look at both pictures"),
                                .agent("The old value is not used any more. I’ll take it out and check again."),
                                .run("pnpm lint apps/ios", "Run the checks again", status: "in_progress")], working: true)
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "work: Ran 4 commands (1 failed)",
                                       "words: The old value is not used any more. I’ll take it out and check again."])
        #expect(page.live?.text == "Running the checks again")
        #expect(Script.steps(page).map(\.title) == ["Built the app", "Ran the iPhone tests", "Checked the code style", "Looked at both pictures",
                                                    "Ran the checks again"])
        #expect(Script.steps(page).map(\.state) == [.done, .done, .failed, .done, .running])
    }

    @Test("18: a picture that the agent made stands after its group") func madePicture() {
        let page = Script.page([ask, .run("xcrun simctl", "Take a picture"),
                                .tool("Generate image", "other", ["prompt": "home"], output: ["savedPath": "/w/out/home.png"], id: "draw"),
                                .agent("The row keeps its height.")])
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "work: Made 1 picture, ran 1 command", "words: ",
                                       "answer: The row keeps its height."])
        guard case .words(let words)? = page.items.dropFirst(2).first else { Issue.record("No picture"); return }
        #expect(words.id == "picture-draw")
        #expect(words.blocks == [.picture(SessionPicture(id: "draw", name: "home.png", source: .path("/w/out/home.png")))])
    }

    @Test("28: what a turn took, from both ways of counting") func details() {
        func turn(_ agent: String, _ usage: Script.Fields) -> SessionTurn? {
            Script.page([.you("hi", id: "ask", ["turnSummary": [
                "agentId": .string(agent), "startedAt": 1_000, "endedAt": 13_000, "usage": .object(usage),
                "run": ["model": "claude-opus-5-6", "effort": "high"]]])]).turns["ask"]
        }
        let counts: Script.Fields = ["inputTokens": 7_200, "cacheReadTokens": 41_000, "cacheWriteTokens": 1_000, "outputTokens": 1_140,
                                     "totalCostUsd": 0.09]
        let exact = turn("claude", counts.merging(["accountingVersion": 1, "inputTokens": 48_200]) { $1 })
        #expect(exact == SessionTurn(agent: "claude", model: "claude-opus-5-6", effort: "high", startedAt: 1_000, endedAt: 13_000,
                                     read: 48_200, cached: 41_000, written: 1_140, dollars: 0.09))
        let old = turn("claude", counts)
        #expect(old?.read == 49_200)
        #expect(old?.dollars == nil)
        #expect(turn("codex", counts)?.read == 7_200)
        #expect(turn("codex", counts.merging(["accountingVersion": 1]) { $1 })?.dollars == nil)
        #expect(turn("codex", counts.merging(["accountingVersion": 1, "costKind": "estimated"]) { $1 })?.dollars == 0.09)
        #expect(Script.page([ask]).turns.isEmpty)
    }

    @Test func aMessageBringsItsFilesAndCanBeChanged() {
        let files: CloudJSONValue = [
            ["name": "one.png", "mimeType": "image/png", "kind": "image", "size": 2_048, "diskPath": ".context/attachments/a/one.png",
             "attachmentId": "a", "thumbnailUri": "data:image/png;base64,AA=="],
            ["name": "sizes.md", "mimeType": "text/markdown", "kind": "file", "size": 90, "diskPath": ".context/attachments/a/sizes.md", "attachmentId": "a"],
        ]
        let page = Script.page([.you("look", ["attachments": files]), .agent("I look."),
                                .you("and this", ["steeredTurnId": "t1"]), .you("by itself", ["autoAction": "resume"]),
                                .you("from Maya’s chat", ["localFrom": ["chatId": "c", "title": "Other", "link": "zeros://c"]])])
        let messages = page.items.compactMap { item in if case .message(let message) = item { message } else { nil } }
        #expect(messages.map(\.canEdit) == [true, false, false, false])
        #expect(messages[0].attachments.map(\.id) == ["a", "a-1"])
        #expect(messages[0].attachments.map(\.isImage) == [true, false])
        #expect(messages[0].attachments[0].path == ".context/attachments/a/one.png")
        #expect(messages[0].attachments[0].thumbnail == "data:image/png;base64,AA==")
        #expect(messages[0].sentAt == Script.start)
        let segments = Script.page([.you("see", ["segments": [["type": "text", "text": "see"], ["type": "attachment", "name": "b.png", "kind": "image"]]])])
        guard case .message(let message)? = segments.items.first else { Issue.record("No message"); return }
        #expect(message.attachments.map(\.name) == ["b.png"])
    }

    @Test func rowsThatSayNothingStayOut() {
        let page = Script.page([ask, .agent("Gone.", ["retracted": true]), .agent("Quiet.", ["display": "quiet"]),
                                .agent("Resumed.", ["resumeBoundary": true]), .init(kind: "subagent", fields: ["marker": "start", "parentToolId": "x"]),
                                .init(kind: "error_notice", fields: ["message": "It broke", "severity": "error"]), .agent("  "),
                                .thought(""), .agent("Here.")])
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "answer: Here."])
        #expect(Script.page([ask, .thought("", ["redacted": true])]).items.count == 2)
    }

    // MARK: Lines

    @Test("43: making room") func compaction() {
        let done = Script.Stored.tool("Compacted context", "compaction", ["trigger": "auto"])
        let now = Script.Stored.tool("Compacting context", "compaction", ["trigger": "auto"], status: "in_progress")
        let failed = Script.Stored.tool("Compaction failed", "compaction", output: ["error": "too long"], status: "failed")
        let page = Script.page([ask, .agent("All rows are moved."), done, .you("go on"), .read("a.swift"), .agent("I keep the timing."), now], working: true)
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "answer: All rows are moved.", "line: Context compacted",
                                       "you: go on", "work: Read 1 file", "words: I keep the timing.", "line: Compacting the chat… (working)"])
        #expect(page.live == nil)
        #expect(Script.lines(Script.page([ask, failed])) == ["you: use the Run stream for working rows"])
        #expect(Script.lines(Script.page([ask, now])) == ["you: use the Run stream for working rows"])
        #expect(Script.page([ask, done], working: true).live?.text == "Thinking")
    }

    private func turn(_ text: String, _ model: String, agent: String = "claude", status: String = "completed") -> Script.Stored {
        .you(text, ["turnSummary": ["agentId": .string(agent), "status": .string(status), "run": ["model": .string(model)]]])
    }

    @Test func theLineComesBeforeTheTurnThatUsedAnotherModelOrAgent() {
        let first = turn("Plan", "claude-opus-5-5"), next = turn("Build", "claude-sonnet-5-6")
        let last = turn("Check", "gpt-5.6", agent: "codex")
        let page = Script.page([first, .agent("Ready"), next, .agent("Done"), last, .agent("Checked")])
        #expect(Script.lines(page) == ["you: Plan", "answer: Ready", "line: Now with Sonnet 5.6",
                                       "you: Build", "answer: Done", "line: Now with Codex, gpt-5.6", "you: Check", "answer: Checked"])
        #expect(Set(page.items.map(\.id)).count == page.items.count)
    }

    @Test func onlyAdjacentAnsweredTurnsWithKnownModelsCount() {
        let first = turn("Plan", "claude-opus-5-5"), next = turn("Build", "claude-sonnet-5-6")
        let reply = Script.Stored.agent("Done")
        for rows in [[next, reply], [first, reply, next], [first, next, reply],
                     [first, reply, .you("Unknown"), reply, next, reply],
                     [first, reply, turn("Same", "claude-opus-5-5[1m]"), reply],
                     [first, reply, turn("Changed", "claude-sonnet-5-6", status: "cancelled"), reply],
                     [first, reply, turn("Changed", "claude-sonnet-5-6", status: "running"), reply]] {
            #expect(!Script.lines(Script.page(rows)).contains { $0.hasPrefix("line:") })
        }
    }

    @Test(arguments: ["failed", "cancelled"])
    func aRetryComparesWithTheLastModelThatAnswered(_ status: String) {
        let first = turn("Plan", "claude-opus-5-5")
        let attempt = turn("Build", "claude-opus-5-5", status: status)
        let retry = turn("Retry", "claude-sonnet-5-6")
        let page = Script.page([first, .agent("Ready"), attempt, retry, .agent("Done")])
        #expect(Script.lines(page) == ["you: Plan", "answer: Ready", "you: Build",
                                       "line: Now with Sonnet 5.6", "you: Retry", "answer: Done"])
    }

    @Test func aMacSwitchIsNotRepeatedAndAPreviousSwitchDoesNotHideTheNextOne() {
        let first = turn("Plan", "claude-opus-5-5"), next = turn("Build", "claude-sonnet-5-6")
        for kind in ["model_switch", "harness_switch"] {
            let mac = Script.Stored.tool("Switched to Sonnet 5.6", kind, ["toModel": "claude-sonnet-5-6"])
            let page = Script.page([first, .agent("Ready"), mac, next, .agent("Done"), turn("More", "claude-opus-5-5"), .agent("OK")])
            #expect(Script.lines(page).filter { $0.hasPrefix("line:") } == ["line: Now with Sonnet 5.6", "line: Now with Opus 5.5"])
        }
    }

    @Test func aProviderFallbackIsNotAPickInEitherDirection() {
        let fallback = Script.Stored.agent("Using a different model.", ["phase": "commentary",
            "modelFallback": ["provider": "claude", "fromModel": "claude-opus-5-5", "toModel": "claude-sonnet-5-6"]])
        let page = Script.page([turn("Plan", "claude-opus-5-5"), .agent("Ready"),
                                turn("Build", "claude-sonnet-5-6"), fallback, .agent("Done"),
                                turn("Check", "claude-opus-5-5"), .agent("Checked")])
        #expect(Script.lines(page) == ["you: Plan", "answer: Ready", "you: Build", "line: Now with Sonnet 5.6",
                                       "answer: Done", "you: Check", "answer: Checked"])
        var quiet = fallback
        quiet.fields["display"] = "quiet"
        let hidden = Script.page([turn("Plan", "claude-opus-5-5"), .agent("Ready"),
                                  turn("Build", "claude-sonnet-5-6"), quiet, .agent("Done")])
        #expect(!Script.lines(hidden).contains { $0.hasPrefix("line:") })
    }

    @Test("44: another mode, model or agent") func switches() {
        func line(_ row: Script.Stored) -> String { Script.lines(Script.page([row])).first ?? "" }
        func mode(_ to: String) -> String { line(.init(kind: "mode_switch", fields: ["from": "default", "to": .string(to), "reason": ""])) }
        func harness(_ title: String, _ input: Script.Fields) -> String { line(.tool(title, "harness_switch", input)) }
        #expect(mode("plan") == "line: Switched to Plan")
        #expect(mode("bypassPermissions") == "line: Switched to Full access")
        #expect(mode("default") == "line: Switched to Ask")
        #expect(mode("acceptEdits") == "line: Switched to Accept edits")
        #expect(harness("Switched to Claude Sonnet 5.6", ["fromAgentId": "claude", "fromModel": "claude-opus-5-6", "toAgentId": "claude",
                                                          "toModel": "claude-sonnet-5-6", "harnessChanged": false]) == "line: Now with Sonnet 5.6")
        #expect(harness("Switched to claude-sonnet-5-6", ["toAgentId": "claude", "toModel": "claude-sonnet-5-6"]) == "line: Now with Sonnet 5.6")
        #expect(harness("Switched to GPT 5.6", ["fromAgentId": "claude", "toAgentId": "codex", "toModel": "gpt-5.6", "harnessChanged": true])
            == "line: Now with Codex, GPT 5.6")
        #expect(harness("Switched to Codex", ["fromAgentId": "claude", "toAgentId": "codex", "toModel": .null, "harnessChanged": true])
            == "line: Now with Codex")
        #expect(line(.agent("Zeros now uses another model.", ["phase": "commentary", "modelFallback": ["toModel": "claude-haiku-5"]])) == "line: Now with Haiku 5")
        #expect(line(.tool("EnterPlanMode", "other")) == "line: Switched to Plan")
    }

    @Test("146: a kind of message this version doesn’t know") func unknownKind() {
        let page = Script.page([ask, .agent("It draws the same pattern.", ["phase": "final_answer"]), .init(id: "new", kind: "hologram", fields: ["a": 1]),
                                .agent("I can change them.")])
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "words: It draws the same pattern.", "unknown",
                                       "answer: I can change them."])
        #expect(page.items[2].id == "new")
        let broken = SessionPage.make([SessionRow(id: "b", kind: "text", payload: "{", createdAt: nil)], .init(), startsHere: true) { _, _ in [] }
        #expect(broken.items == [.unknown(id: "b")])
    }

    @Test func theWorkspacesOwnWordsAreNotes() {
        let page = Script.page([ask, .init(kind: "text", fields: ["role": "system", "text": "**Session** resumed\nMore."]),
                                .agent("Woke up as planned.", ["wakeupNotice": ["source": "schedule"]])])
        #expect(Script.lines(page).dropFirst() == ["note: Session resumed", "note: Woke up as planned."])
    }

    @Test func onlyMarkedCodexPlansFoldEvenWhenTheNextMessageSoundsLikeApproval() {
        let plan = Script.Stored.agent("# A plan\n1. Check", id: "p", ["codexPlanReady": true])
        let next = Script.Stored.you("Implement the approved plan.")
        let page = Script.page([ask, plan, next, .agent("Done")])
        #expect(Script.lines(page) == ["you: use the Run stream for working rows", "plan", "you: Implement the approved plan.", "answer: Done"])
        #expect(page.items.filter { $0.id == "p" }.count == 1)
        let prose = Script.page([ask, .agent("# A plan\n1. Check"), next])
        #expect(!Script.lines(prose).contains("plan"))
        let gone = Script.page([ask, .agent("Old", ["codexPlanReady": true, "retracted": true]), next])
        #expect(!Script.lines(gone).contains("plan"))
    }

    @Test func questionsAndPlansStandInTheChatOnceTheyAreOver() {
        let input: Script.Fields = ["questions": [["question": "Which size?", "options": []]]]
        let over: CloudJSONValue = ["zerosQuestion": ["outcome": "answered", "answers": [["prompt": "Which size?", "value": "Both"]]]]
        let waits = Script.Stored.tool("AskUserQuestion", "question", input, status: "pending")
        #expect(Script.lines(Script.page([ask, .tool("AskUserQuestion", "question", input, output: over), .agent("Both it is.")])).dropFirst()
            == ["answered", "answer: Both it is."])
        let asking = Script.page([ask, .read("a.swift"), waits], working: true)
        #expect(Script.lines(asking).dropFirst() == ["work: Read 1 file"])
        #expect(asking.live == nil)

        func plan(_ status: String) -> Script.Stored { .tool("ExitPlanMode", "other", ["plan": "# Move the rows\nOne by one."], status: status) }
        #expect(Script.lines(Script.page([ask, plan("completed")])).last == "plan")
        #expect(Script.lines(Script.page([ask, plan("failed")])).last == "plan")
        #expect(Script.lines(Script.page([ask, plan("pending")], working: true)).count == 1)
        #expect(Script.lines(Script.page([ask, plan("pending"), .you("do it otherwise")])).dropFirst() == ["plan", "you: do it otherwise"])
    }

    // MARK: While the agent works

    @Test("29: the first seconds") func thinking() {
        let empty = Script.page([ask], working: true)
        #expect(empty.live == SessionLive(text: "Thinking", since: Script.start))
        let thought = Script.page([ask, .thought(id: "t")], working: true)
        #expect(Script.lines(thought).count == 1)
        #expect(thought.live?.text == "Thinking")
        #expect(thought.live?.since == Script.start + 2_000)
        #expect(thought.live?.work?.steps.map(\.state) == [.running])
        #expect(Script.page([], working: true).live?.text == "Thinking")
        #expect(Script.page([]).items.isEmpty)
    }

    @Test("30: groups and in-between messages") func groups() {
        let page = Script.page([ask, .agent("I’ll look at how the rows get their mark first."), .read("a.swift"), .read("b.swift"), .search("agent"),
                                .agent("Two places draw the mark on their own."), .edit("a.swift"), .edit("b.swift"), .agent("I’ll check them."),
                                .run("pnpm test:ios", "Run the iPhone tests", status: "in_progress", id: "tests")], working: true)
        #expect(Script.lines(page).dropFirst() == ["words: I’ll look at how the rows get their mark first.", "work: Explored 3 files",
                                                   "words: Two places draw the mark on their own.", "work: Edited 2 files", "words: I’ll check them."])
        #expect(page.live?.text == "Running the iPhone tests")
        #expect(page.live?.since == Script.start + 18_000)
        #expect(page.live?.work?.id == "tests")
        #expect(page.live?.waits == false)
    }

    @Test("31: the answer is being written") func writing() {
        let page = Script.page([ask, .edit("a.swift"), .edit("b.swift"), .run("pnpm test"), .agent("Working rows now use")], working: true)
        #expect(Script.lines(page).dropFirst() == ["work: Edited 2 files, ran 1 command", "writing: Working rows now use"])
        #expect(page.live == SessionLive(text: "Writing", since: Script.start))
        let quiet = Script.page([ask, .run("pnpm test"), .agent("Working rows now use")], working: true, notes: false)
        #expect(Script.lines(quiet).dropFirst() == ["work: Ran 1 command", "writing: Working rows now use"])
    }

    @Test("34: the group at work holds what is done and what runs") func command() {
        let page = Script.page([ask, .edit("ActivityLead.swift"), .edit("PuzzleGlyph.swift"),
                                .run("pnpm test:ios --only LaunchTests", "Run the iPhone tests", status: "in_progress")], working: true)
        #expect(page.live?.text == "Running the iPhone tests")
        #expect(page.live?.work?.title == "Edited 2 files, ran 1 command")
        #expect(page.live?.work?.steps.map(\.state) == [.done, .done, .running])
        #expect(page.live?.since == Script.start + 2_000)
        #expect(Script.lines(page).count == 1)
        // Between two steps it thinks, and the group stays open.
        let between = Script.page([ask, .edit("ActivityLead.swift")], working: true)
        #expect(between.live?.text == "Thinking")
        #expect(between.live?.work?.steps.count == 1)
    }

    @Test("152: in-between messages off") func notesOff() {
        let rows: [Script.Stored] = [ask, .agent("I’ll look at how the rows get their **mark** first.\nThen more."), .read("ActivityLead.swift"),
                                     .read("PuzzleGlyph.swift"), .search("style: .agent"), .agent("Two places draw the mark on their own"),
                                     .edit("ActivityLead.swift"), .edit("PuzzleGlyph.swift"),
                                     .run("pnpm test:ios", "Run the iPhone tests", status: "in_progress")]
        let page = Script.page(rows, working: true, notes: false)
        #expect(Script.lines(page).count == 1)
        #expect(page.live?.text == "Running the iPhone tests")
        #expect(page.live?.work?.title == "Explored 3 files, edited 2 files, ran 1 command")
        #expect(page.live?.work?.steps[4].title == "Two places draw the mark on their own")
        #expect(page.live?.work?.steps[4].kind == .said)
        let done = Script.page(rows.dropLast() + [.agent("Both use one view now.")], notes: false)
        #expect(Script.lines(done).dropFirst() == ["work: Explored 3 files, edited 2 files", "answer: Both use one view now."])
        #expect(done.items[1].id == page.live.flatMap(\.work).map { "work-" + $0.id })
    }

    @Test("41: only background tasks are waited for") func backgroundTasks() {
        let tasks = [SessionTask(id: "b1", kind: .command, name: "pnpm dev", command: "pnpm dev", startedAt: nil, summary: nil, lastTool: nil, dueAt: nil)]
        let rows: [Script.Stored] = [ask, .run("pnpm dev"), .run("pnpm test:all"), .agent("Both are running.")]
        let page = Script.page(rows, working: true) { $0.tasks = tasks; $0.waitsForTasks = true }
        #expect(Script.lines(page).dropFirst() == ["work: Ran 2 commands", "words: Both are running."])
        #expect(page.live == SessionLive(text: "Waiting for background tasks", since: Script.start, waits: true))
        // The turn's end is written down, and the workspace still says that it works.
        let ended = Script.page([.you("start them", ["turnSummary": ["agentId": "claude", "endedAt": .integer(Int64(Script.start + 60_000))]])]
            + rows.dropFirst(), working: true) { $0.tasks = tasks }
        #expect(ended.live?.text == "Waiting for background tasks")
        #expect(Script.page(rows) { $0.tasks = tasks }.live == nil)
    }

    @Test func aMessageOnItsWayIsTheTurnAtWork() {
        let rows: [Script.Stored] = [ask, .run("pnpm test", status: "in_progress"), .agent("Done.")]
        let page = Script.page(rows, working: true) { $0.delivered = "new"; $0.deliveredAt = 77 }
        #expect(Script.lines(page).last == "answer: Done.")
        #expect(page.live == SessionLive(text: "Thinking", since: 77))
        #expect(!Script.steps(page).contains { $0.state == .running })
        let arrived = Script.page(rows + [.you("next", id: "new")], working: true) { $0.delivered = "new" }
        #expect(arrived.live == SessionLive(text: "Thinking", since: Script.start + 6_000))
    }

    @Test func nothingRunsAfterATurnWasStopped() {
        let page = Script.page([ask, .thought(), .run("pnpm test", "Run the tests", status: "in_progress")])
        #expect(page.live == nil)
        #expect(Script.lines(page).dropFirst() == ["work: Ran 1 command"])
        #expect(Script.steps(page).map(\.state) == [.done, .done])
        let next = Script.page([ask, .run("pnpm test", status: "in_progress"), .you("go on"), .read("a.swift", status: "in_progress")], working: true)
        #expect(Script.steps(next).map(\.state) == [.done, .running])
    }

    @Test func whatWaitsForYouIsNotInTheChat() {
        let page = Script.page([ask, .read("a.swift"), .run("rm -r build", "Remove the build", status: "pending")], working: true) { $0.waitsForYou = true }
        #expect(Script.lines(page).dropFirst() == ["work: Read 1 file"])
        #expect(page.live == nil)
    }

    @Test func wordsBeforeAQuestionAreWhole() {
        func isWriting(_ waits: Bool) -> Bool? {
            let page = Script.page([ask, .agent("One choice is yours.")], working: true) { $0.waitsForYou = waits }
            guard case .words(let words)? = page.items.last else { return nil }
            return words.isWriting
        }
        #expect(isWriting(false) == true)
        #expect(isWriting(true) == false)
    }

    @Test func codexSaysWhichWordsAreTheAnswer() {
        let rows: [Script.Stored] = [ask, .agent("I read first.", ["phase": "commentary"]), .read("a.swift"),
                                     .agent("Half of it.", ["phase": "partial_answer"]), .run("pnpm test"), .agent("All of it.", ["phase": "final_answer"])]
        #expect(Script.lines(Script.page(rows, notes: false)).dropFirst()
            == ["work: Read 1 file", "words: Half of it.", "work: Ran 1 command", "answer: All of it."])
        let live = Script.page([ask, .agent("I read first.", ["phase": "commentary"])], working: true, notes: false)
        #expect(live.live?.text == "Thinking")
        #expect(live.live?.work?.steps.map(\.title) == ["I read first."])
    }

    @Test func aThoughtLastsUntilTheNextRow() {
        let page = Script.page([ask, .thought(), .read("a.swift").later(8_000), .thought(), .you("stop")])
        #expect(Script.steps(page).map(\.title) == ["Thought for 8s", "Read a.swift", "Thought"])
    }
}
