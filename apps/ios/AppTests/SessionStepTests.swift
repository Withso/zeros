import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What each step is called, from the rows of Claude, Codex and Cursor.
struct SessionStepTests {
    private typealias Script = SessionRowsScript
    private typealias Stored = SessionRowsScript.Stored

    private func names(_ stored: Stored) -> [String] {
        Script.step(stored).map { [$0.title, $0.doing] } ?? []
    }

    @Test("36: every kind of step, as Claude stores it") func claude() {
        let steps: [(Stored, SessionStep.Kind, String, String)] = [
            (.thought(lasted: 8_000), .thought, "Thought for 8s", "Thinking"),
            (.read("/home/zeros/w/App/Design/RowMetrics.swift"), .read, "Read RowMetrics.swift", "Reading RowMetrics.swift"),
            (.read("shots/home.png"), .picture, "Looked at home.png", "Looking at home.png"),
            (.edit("App/ActivityLead.swift"), .edited, "Edited ActivityLead.swift", "Editing ActivityLead.swift"),
            (.tool("Delete", "delete", ["path": "App/OldLoader.swift"]), .deleted, "Deleted OldLoader.swift", "Deleting OldLoader.swift"),
            (.tool("Move", "move", ["path": "App/PuzzleGlyph.swift"]), .moved, "Moved PuzzleGlyph.swift", "Moving PuzzleGlyph.swift"),
            (.run("pnpm test:ios", "Run the iPhone tests"), .command, "Ran the iPhone tests", "Running the iPhone tests"),
            (.search("style: .agent"), .searched, "Searched for “style: .agent”", "Searching for “style: .agent”"),
            (.tool("LS", "list", ["path": "apps/ios/App"]), .listed, "Listed apps/ios/App", "Listing apps/ios/App"),
            (.tool("WebSearch", "web_search", ["query": "run stream"]), .web, "Searched the web", "Searching the web"),
            (.tool("WebFetch", "fetch", ["url": "https://developer.apple.com/documentation/swiftui"]), .opened, "Opened developer.apple.com",
             "Opening developer.apple.com"),
            (.helper("Review the diff", call: "h"), .helper, "Helper: Review the diff", "Helper: Review the diff"),
            (.tool("mcp__linear__get_issue", "mcp", ["id": "ZER-1"]), .connector, "Linear: Get issue", "Linear: Get issue"),
            (.tool("mcp__zeros__open_pull_request", "mcp", ["title": "Rows"], output: "Opened pull request #1598: https://example.invalid/1598"),
             .pullRequest, "Opened pull request #1598", "Opening a pull request"),
            (.tool("Skill", "skill", ["skill": "zeros-ui"]), .skill, "Used the skill zeros-ui", "Using the skill zeros-ui"),
            (.tool("TodoWrite", "other", ["todos": [["content": "A", "status": "completed"], ["content": "B", "status": "completed"],
                                                    ["content": "C", "status": "completed"], ["content": "D", "status": "in_progress"],
                                                    ["content": "E", "status": "pending"]]]), .tasks, "Updated the task list", "Updating the task list"),
            (.tool("TaskOutput", "other", ["task_ids": ["a", "b"]]), .waited, "Waited for 2 background tasks", "Waiting for 2 background tasks"),
        ]
        for (stored, kind, title, doing) in steps {
            let step = Script.step(stored)
            #expect(step?.kind == kind)
            #expect(step?.title == title)
            #expect(step?.doing == doing)
        }
        let tasks = steps.compactMap { Script.step($0.0) }.first { $0.kind == .tasks }
        #expect(tasks?.note == "3 of 5")
        let edited = steps.compactMap { Script.step($0.0) }.first { $0.kind == .edited }
        #expect(edited?.added == 2)
        #expect(edited?.removed == 1)
    }

    @Test("36: the same as Codex stores it") func codex() {
        #expect(names(.tool("pnpm test:ios", "execute", ["command": ["bash", "-lc", "pnpm test:ios --only LaunchTests"]]))
            == ["Ran pnpm test:ios --only LaunchTests", "Running pnpm test:ios --only LaunchTests"])
        #expect(names(.tool("cat", "execute", ["command": "cat App/RowMetrics.swift", "commandActions": [
            ["type": "read", "command": "cat App/RowMetrics.swift", "name": "RowMetrics.swift", "path": "/w/App/RowMetrics.swift"]]]))
            == ["Read RowMetrics.swift", "Reading RowMetrics.swift"])
        #expect(names(.tool("cat", "execute", ["command": "cat a b", "commandActions": [["type": "read", "path": "a"], ["type": "read", "path": "b"]]]))
            == ["Read 2 files", "Reading 2 files"])
        #expect(names(.tool("rg", "execute", ["command": "rg x", "commandActions": [["type": "read", "path": "a"], ["type": "search", "query": "x"]]]))
            == ["Ran rg x", "Running rg x"])
        #expect(names(.tool("Edit files", "edit", ["changes": [["path": "/w/App/A.swift", "kind": ["type": "update"], "diff": "@@ -1 +1 @@\n-a\n+b"]]]))
            == ["Edited A.swift", "Editing A.swift"])
        #expect(names(.tool("Edit files", "edit", ["changes": [["path": "a", "kind": ["type": "add"], "diff": "x"], ["path": "b", "kind": ["type": "delete"], "diff": "y"]]]))
            == ["Edited 2 files", "Editing 2 files"])
        #expect(Script.step(.tool("Edit files", "edit", ["changes": [["path": "Old.swift", "kind": ["type": "delete"], "diff": "y"]]]))?.title == "Deleted Old.swift")
        #expect(Script.step(.tool("Edit files", "edit", ["changes": [["path": "Old.swift", "kind": ["type": "update", "move_path": "New.swift"], "diff": ""]]]))?.kind == .moved)
        #expect(names(.tool("wait", "other", ["tool": "wait", "receiverThreadIds": ["a", "b"]])) == ["Waited for 2 helpers", "Waiting for 2 helpers"])
        #expect(names(.tool("get_issue", "mcp", ["server": "linear", "tool": "get_issue", "arguments": ["id": "ZER-1"]]))[0] == "Linear: Get issue")
        #expect(names(.tool("Updating plan", "other", ["plan": [["step": "One", "status": "completed"], ["step": "Two", "status": "pending"]]]))[0]
            == "Updated the task list")
        #expect(names(.tool("Searching web", "web_search", ["query": "", "action": ["type": "open_page", "url": "https://www.swift.org/blog"]]))[0] == "Opened swift.org")
    }

    @Test("36: the same as Cursor stores it") func cursor() {
        #expect(names(.tool("Shell", "execute", ["command": "ls -la"], output: ["value": ["stdout": "a", "stderr": "", "exitCode": 0]]))[0] == "Ran ls -la")
        #expect(names(.tool("Read file", "read", ["path": "App/A.swift"]))[0] == "Read A.swift")
        #expect(names(.tool("Glob", "search", ["globPattern": "**/*.swift"]))[0] == "Searched for “**/*.swift”")
        #expect(names(.tool("mcp", "mcp", ["providerIdentifier": "linear", "toolName": "get_issue", "args": [:]]))[0] == "Linear: Get issue")
        let helper = Script.step(.tool("Subagent", "task", ["description": "Review the diff", "prompt": "Read it.", "subagentType": ["kind": "explore"]]))
        #expect(helper?.title == "Helper: Review the diff")
        #expect(Script.step(.tool("Updating todos", "other", output: ["success": ["todos": [["content": "A", "status": "TODO_STATUS_COMPLETED"]]]]))?.note == "1 of 1")
    }

    @Test func aStepWithoutDetailsStillHasAName() {
        #expect(names(.tool("Bash", "execute")) == ["Ran a command", "Running a command"])
        #expect(names(.tool("Read", "read")) == ["Read a file", "Reading a file"])
        #expect(names(.tool("Edit", "edit")) == ["Edited a file", "Editing a file"])
        #expect(names(.tool("Grep", "search")) == ["Searched the files", "Searching the files"])
        #expect(names(.tool("LS", "list")) == ["Listed the files", "Listing the files"])
        #expect(names(.tool("Fetch", "fetch")) == ["Opened a page", "Opening a page"])
        #expect(names(.tool("Skill", "skill")) == ["Used a skill", "Using a skill"])
        #expect(names(.tool("Mystery tool", "brand_new")) == ["Used Mystery tool", "Using Mystery tool"])
        #expect(names(.tool("", nil)) == ["Used a tool", "Using a tool"])
        #expect(names(.tool("mcp__zeros__open_pull_request", "mcp")) == ["Opened a pull request", "Opening a pull request"])
        #expect(names(.tool("x", "mcp", ["appContext": ["appName": "GitHub", "actionName": "list_issues"]]))[0] == "GitHub: List issues")
    }

    @Test func ordersAreToldAsAStory() {
        func told(_ order: String) -> [String?] { [SessionVerbs.tell(order)?.done, SessionVerbs.tell(order)?.doing] }
        #expect(told("Check the code style") == ["Checked the code style", "Checking the code style"])
        #expect(told("List the changed files") == ["Listed the changed files", "Listing the changed files"])
        #expect(told("Look at both pictures") == ["Looked at both pictures", "Looking at both pictures"])
        #expect(told("Install packages and run the tests") == ["Installed packages and ran the tests", "Installing packages and running the tests"])
        #expect(told("Find the build and test files")[0] == "Found the build and test files")
        #expect(told("Commit") == ["Committed", "Committing"])
        #expect(told("Format the code")[0] == "Formatted the code")
        #expect(told("Running the tests") == ["Ran the tests", "Running the tests"])
        #expect(told("iPhone tests") == [nil, nil])
        // Nothing to turn: the words stay as the agent wrote them.
        #expect(names(.run("x", "Tests des iPhones")) == ["Tests des iPhones", "Tests des iPhones"])
    }

    @Test func aShellAroundACommandIsTakenOffOnlyWhereNothingChanges() {
        func typed(_ command: CloudJSONValue) -> String? {
            Script.rows([.tool("x", "execute", ["command": command])]).first.flatMap(SessionCommand.typed)
        }
        #expect(typed("/bin/zsh -lc 'pnpm test'") == "pnpm test")
        #expect(typed("bash -lc \"echo \\\"hi\\\"\"") == "echo \"hi\"")
        #expect(typed("bash -lc \"echo $HOME\"") == "bash -lc \"echo $HOME\"")
        #expect(typed("bash -lc 'a' && b") == "bash -lc 'a' && b")
        #expect(typed(["git", "commit", "-m", "two words"]) == "git commit -m 'two words'")
        #expect(typed("") == nil)
    }

    @Test func aListThatGrowsOneTaskAtATimeSaysHowFarItIs() {
        func change(_ kind: String, _ input: Script.Fields, _ output: CloudJSONValue? = nil) -> Stored { .tool("Task", kind, input, output: output) }
        let page = Script.page([
            change("task_create", ["subject": "One"], ["task": ["id": "1", "subject": "One"]]),
            change("task_create", ["subject": "Two"], "Task #2 created successfully: Two"),
            change("task_update", ["taskId": "1", "status": "completed"]),
            change("task_update", ["taskId": "2", "status": "deleted"]),
        ])
        #expect(Script.steps(page).map(\.note) == ["0 of 1", "0 of 2", "1 of 2", "1 of 1"])
        #expect(Script.lines(page) == ["work: Updated the task list"])
    }

    // MARK: Opened steps

    private func boxes(_ stored: Stored) -> [SessionStepBox] { Script.step(stored).map(SessionStepBoxes.make) ?? [] }

    @Test("34: a command’s boxes") func commandBoxes() {
        let claude = boxes(.run("pnpm test:ios", "Run the iPhone tests"))
        #expect(claude.map(\.title) == ["Command", "Output"])
        #expect(claude.map(\.content) == [.command("pnpm test:ios"), .output("done", leftOut: 0)])
        #expect(claude.map(\.id) == [0, 1])
        let codex = boxes(.tool("x", "execute", ["command": "ls"], output: ["exitCode": 0, "output": "\u{1b}[32ma\u{1b}[0m\nb\n", "status": "completed"]))
        #expect(codex.last?.content == .output("a\nb", leftOut: 0))
        let cursor = boxes(.tool("x", "execute", ["command": "ls"], output: ["value": ["stdout": "a", "stderr": "careful", "exitCode": 0]]))
        #expect(cursor.last?.content == .output("a\ncareful", leftOut: 0))
        let long = boxes(.tool("x", "execute", ["command": "seq"], output: .string((1...1_000).map(String.init).joined(separator: "\n"))))
        guard case .output(let text, let leftOut)? = long.last?.content else { Issue.record("No output"); return }
        #expect(leftOut == 600)
        #expect(text.hasSuffix("1000"))
        #expect(long.last?.copyText.hasPrefix("1\n2") == true)
    }

    @Test("35: what a failed command says") func failureBoxes() {
        let claude = boxes(.tool("Bash", "execute", ["command": "pnpm lint"], output: "Exit code 1\nvalue never used", status: "failed"))
        #expect(claude.map(\.title) == ["Command", "Error"])
        #expect(claude.last?.content == .error("Exit code 1\nvalue never used", leftOut: 0))
        let codex = boxes(.tool("x", "execute", ["command": "pnpm lint"], output: ["exitCode": 1, "output": "2 errors\n"], status: "failed"))
        #expect(codex.last?.content == .error("2 errors\nexit 1", leftOut: 0))
        let refused = boxes(.tool("Edit", "edit", ["file_path": "a"], output: "<tool_use_error>File has not been read yet</tool_use_error>", status: "failed"))
        #expect(refused.map(\.title) == ["Error"])
        #expect(refused.last?.copyText == "File has not been read yet")
        #expect(boxes(.tool("x", "other", status: "failed")).last?.copyText == "It failed and gave no reason")
    }

    @Test func theBoxesOfOtherSteps() {
        #expect(boxes(.read("a/Row.swift")).map(\.title) == ["Row.swift"])
        #expect(boxes(.read("a/Row.swift")).first?.content == .output("struct Row {}", leftOut: 0))
        #expect(boxes(.edit("a.swift")).map(\.title) == ["Change"])
        #expect(boxes(.search("x")).map(\.title) == ["Output"])
        #expect(boxes(.tool("Grep", "search", ["pattern": "x"])).first?.copyText == "Nothing found")
        #expect(boxes(.tool("mcp__linear__get_issue", "mcp", ["id": "ZER-1"], output: "Rows")).map(\.content)
            == [.input("id: ZER-1"), .output("Rows", leftOut: 0)])
        let picture = boxes(.tool("Read", "read", ["file_path": "a.png"], ["content": [
            ["type": "content", "content": ["type": "image", "data": "AA==", "mimeType": "image/png"]]]]))
        guard case .pictures(let shown)? = picture.first?.content else { Issue.record("No picture"); return }
        #expect(shown.map(\.source) == [.data("data:image/png;base64,AA==")])
        #expect(boxes(.thought("I look first.")).map(\.copyText) == ["I look first."])
        #expect(boxes(.tool("TodoWrite", "other", ["todos": [["content": "A", "status": "completed"], ["content": "B", "status": "pending"]]])).map(\.copyText)
            == ["[x] A\n[ ] B"])
    }

    @Test func aProgressBarReadsAsItStoodLast() {
        #expect(SessionStepOutput.plain("10%\r50%\r100%\ndone\r\n") == "100%\ndone\n")
        #expect(SessionStepOutput.plain("a\u{8}b") == "b")
        #expect(SessionStepOutput.plain("\u{1b}]0;title\u{7}x") == "x")
    }
}
