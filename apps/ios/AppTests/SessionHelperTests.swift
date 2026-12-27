import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Helpers: their card, their own page, and how they stand.
struct SessionHelperTests {
    private typealias Script = SessionRowsScript
    private typealias Stored = SessionRowsScript.Stored
    private let ask = Stored.you("review this before I merge it", id: "ask")

    private func helper(_ stored: [Stored], working: Bool = false, _ change: (inout SessionPageInputs) -> Void = { _ in }) -> SessionHelper? {
        Script.page([ask] + stored, working: working, change).helpers.values.first
    }

    private func task(_ id: String, summary: String? = nil) -> SessionTask {
        SessionTask(id: id, kind: .agent, name: "Mac", command: nil, startedAt: nil, summary: summary, lastTool: nil, dueAt: nil)
    }

    @Test("37: one helper is a card too, with what it does now") func oneHelper() {
        let page = Script.page([ask, .agent("I’ll let a second agent read the change."), .helper("Review the change", call: "h"),
                                .read("WorkspaceRow.swift", status: "in_progress").of("h"),
                                .run("pnpm test:ios", "Run the iPhone tests", status: "in_progress")], working: true)
        #expect(Script.lines(page).dropFirst() == ["words: I’ll let a second agent read the change.",
                                                   "helpers: Review the change | running | Reading WorkspaceRow.swift"])
        #expect(page.live?.text == "Running the iPhone tests")
        #expect(page.live?.work?.steps.count == 1)
        #expect(page.helpers["h"]?.startedAt == Script.start + 4_000)
        #expect(page.helpers["h"]?.endedAt == nil)
        #expect(page.helpers["h"]?.inBackground == false)
    }

    @Test("38: a helper’s own page") func ownPage() {
        let prompt = "Read the change of this branch. Answer with a short list."
        let page = Script.page([ask, .helper("Review the change", prompt: prompt, call: "h"), Stored.you(prompt).of("h"), .read("a.swift").of("h"),
                                .read("b.swift").of("h"), .search("x").of("h"), .run("pnpm lint").of("h"), .agent("The timing is right.").of("h"),
                                .run("sizes", "Check the sizes", status: "in_progress").of("h")], working: true)
        let helper = page.helpers["h"]
        #expect(helper?.task == prompt)
        #expect(helper?.items.map(Script.line) == ["work: Explored 3 files, ran 1 command", "words: The timing is right."])
        #expect(helper?.live?.text == "Checking the sizes")
        #expect(helper?.line == "Checking the sizes")
        #expect(page.live == SessionLive(text: "Waiting for 1 helper", since: Script.start))
        #expect(Script.lines(page).count == 2)
    }

    @Test("39: several helpers in one card") func several() {
        let missing: CloudJSONValue = ["message": "Couldn’t find the folder"]
        let page = Script.page([
            ask, .helper("Mac", status: "completed", call: "mac", output: ["status": "completed", "agentId": "a1"],
                         ["content": [["type": "content", "content": ["type": "text", "text": "## Found 2 places\nBoth in Home."]]], "settledAt": .integer(Int64(Script.start + 72_000))]),
            .helper("iPhone", call: "ios"), .helper("Android", call: "android"),
            .helper("Website", status: "failed", call: "web", output: missing),
            .read("PuzzleGlyph.swift", status: "in_progress").of("ios"), .search("RunStream", status: "in_progress").of("android"),
        ], working: true)
        #expect(Script.lines(page).dropFirst() == ["helpers: Mac | done | Found 2 places; iPhone | running | Reading PuzzleGlyph.swift; "
            + "Android | running | Searching “RunStream”; Website | failed | Couldn’t find the folder"])
        #expect(page.live == SessionLive(text: "Waiting for 2 helpers", since: Script.start))
        #expect(page.items.last?.id == "helpers-mac")
        #expect(page.helpers["mac"]?.endedAt == Script.start + 72_000)
        #expect(page.helpers["mac"]?.items.map(Script.line) == ["words: ## Found 2 places\nBoth in Home."])
        #expect(page.helpers["mac"]?.items.first?.id == "mac-report")
    }

    @Test func stepsBetweenHelpersPartTheirCards() {
        let done = Script.page([ask, .helper("A", status: "completed", call: "a"), .read("x"), .helper("B", status: "completed", call: "b"),
                                .tool("SendMessage", "other", ["to": "B"]), .helper("C", status: "completed", call: "c"), .agent("Done.")])
        #expect(Script.lines(done).dropFirst() == ["helpers: A | done | -", "work: Read 1 file", "helpers: B | done | -; C | done | -",
                                                   "work: Message to B", "answer: Done."])
    }

    @Test("40: a helper in the background") func background() {
        let launched: CloudJSONValue = ["status": "async_launched", "agentId": "t1"]
        let start = Stored.helper("Mac", status: "completed", call: "h", output: launched)
        let record = Stored.tool("Mac", "background_task", ["taskId": "t1", "taskType": "local_agent", "name": "Mac"], status: "in_progress", id: "r")
        let after: [Stored] = [start, record, .agent("Three helpers are on their way.")]

        let listed = helper(after) { $0.tasks = [task("t1", summary: "Reading run-stream.tsx")] }
        #expect(listed?.state == .running)
        #expect(listed?.inBackground == true)
        #expect(listed?.taskID == "t1")
        #expect(listed?.line == "Reading run-stream.tsx")
        // Nothing says that it goes on: the chat rests, and it doesn't look as if it failed.
        #expect(helper(after)?.state == .done)
        #expect(helper([start], working: true)?.state == .running)
        // The workspace hasn't answered yet: its stored row says that it goes on. A row of an older run has none.
        #expect(helper(after) { $0.awaitsTasks = true }?.state == .running)
        #expect(helper([start]) { $0.awaitsTasks = true }?.state == .done)

        var settled = record
        settled.fields["status"] = "completed"
        settled.fields["settledAt"] = .integer(Int64(Script.start + 90_000))
        let over = Script.page([ask, start, Stored.agent("Found 3 places.").of("h"), settled, .agent("Mac is done.")])
        #expect(Script.lines(over).dropFirst() == ["helpers: Mac | done | Found 3 places.", "answer: Mac is done."])
        #expect(over.helpers["h"]?.endedAt == Script.start + 90_000)

        settled.fields["status"] = "failed"
        settled.fields["rawOutput"] = ["status": "failed", "error": "No more room"]
        #expect(helper([start, settled])?.line == "No more room")
        settled.fields["rawOutput"] = ["status": "stopped"]
        #expect(helper([start, settled])?.line == "Stopped")
        // Waiting for it is not what the main agent does.
        let page = Script.page([ask] + after.dropLast(), working: true) { $0.tasks = [task("t1")] }
        #expect(page.live?.text == "Thinking")
    }

    @Test func aStoppedHelperSaysSo() {
        let page = Script.page([ask, .helper("Review", call: "h"), .read("a.swift", status: "in_progress").of("h")])
        #expect(Script.lines(page).dropFirst() == ["helpers: Review | failed | Stopped"])
        #expect(page.helpers["h"]?.live == nil)
        #expect(page.helpers["h"]?.items.map(Script.line) == ["work: Read 1 file"])
    }

    @Test func aHelperOfAHelperHasItsOwnPage() {
        let page = Script.page([ask, .helper("Outer", call: "o"), Stored.helper("Inner", call: "i").of("o"),
                                .read("deep.swift", status: "in_progress").of("i")], working: true)
        #expect(Script.lines(page).dropFirst() == ["helpers: Outer | running | Waiting for 1 helper"])
        #expect(Set(page.helpers.keys) == ["o", "i"])
        #expect(page.helpers["o"]?.items.map(Script.line) == ["helpers: Inner | running | Reading deep.swift"])
        // Rows that name each other end somewhere.
        let loop = Script.page([Stored.helper("A", call: "a").of("b"), Stored.helper("B", call: "b").of("a"), Stored.helper("C", call: "c").of("c")])
        #expect(loop.items.isEmpty)
    }

    @Test func aHelpersNameComesFromWhatIsThere() {
        func name(_ kind: String, _ input: Script.Fields, title: String = "Agent") -> String? {
            Script.rows([.tool(title, kind, input)]).first.map(SessionHelperReader.name)
        }
        #expect(name("subagent", ["description": "Review the diff", "prompt": "Read"]) == "Review the diff")
        #expect(name("subagent", ["type": "subAgentActivity", "agentThreadId": "x", "agentPath": "/root/review_diff"]) == "Review diff")
        #expect(name("subagent", ["subagent_type": "code-reviewer"]) == "Code reviewer")
        #expect(name("task", ["subagentType": ["kind": "explore"], "prompt": "Read"]) == "Explore")
        #expect(name("subagent", ["prompt": "Read the change.\nThen more."]) == "Read the change.")
        #expect(name("subagent", [:]) == "Helper")
    }

    @Test func cursorsReportStandsInTheRow() {
        let page = Script.page([ask, .tool("Subagent", "task", ["description": "Review", "prompt": "Read."], output: ["value": ["report": "All good."]], call: "h")])
        #expect(Script.lines(page).last == "helpers: Review | done | All good.")
        // The same words as its last ones don't stand there twice.
        let twice = Script.page([ask, .helper("Review", status: "completed", call: "h", output: ["report": "All good."]), Stored.agent("All good.").of("h")])
        #expect(twice.helpers["h"]?.items.map(Script.line) == ["words: All good."])
    }

    @Test func aBackgroundCommandStandsOnlyOnce() {
        let page = Script.page([ask, .run("pnpm dev", "Start the server"),
                                .tool("pnpm dev", "background_task", ["taskId": "b", "taskType": "local_bash", "command": "pnpm dev"], status: "in_progress"),
                                .agent("It is up.")])
        #expect(Script.steps(page).map(\.title) == ["Started the server"])
        let alone = Script.page([ask, .tool("x", "background_task", ["taskId": "b", "taskType": "local_bash", "command": "pnpm dev"], status: "in_progress"),
                                 .agent("It is up.")]) { $0.tasks = [task("b")] }
        #expect(Script.steps(alone).map(\.title) == ["Ran pnpm dev"])
        #expect(Script.steps(alone).map(\.state) == [.running])
    }

    @Test func rowsOfAHelperThatIsNotLoadedWait() {
        let page = Script.page([ask, Stored.read("a.swift").of("missing"), Stored.agent("From far away.").of("missing")])
        #expect(Script.lines(page).count == 1)
    }
}
