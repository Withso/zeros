#if DEBUG
import Foundation
import ZerosCore

/// Groups of steps, with rows as the server keeps those of Claude.
nonisolated extension SessionSample {
    static func steps(_ name: String) -> SessionSample? {
        switch name {
        case "thinking-29": SessionSample(messages: [ask(ago: 5), thought(4, "I need to find where the rows draw it.")], live: .working)
        case "groups-30": SessionSample(messages: grouped, live: .working)
        case "steps-32", "change-33": SessionSample(messages: [ask(ago: 90)] + work + [answer])
        case "command-34": SessionSample(messages: running, live: .working)
        case "failed-35": SessionSample(messages: failed, live: .working)
        case "every-36": SessionSample(messages: [ask(ago: 90)] + files + tools + [answer])
        case "folded-152": SessionSample(messages: folded, live: .working)
        default: nil
        }
    }

    // MARK: The chats

    private typealias Row = SessionSample.Message

    private static let answer = Row.agent("Working rows now use the Run stream, with the timing of the Mac. The tests pass on both sizes.", ago: 5)

    private static func ask(ago: Double) -> Row {
        .user("use the run stream loader for working rows, and match the timing of the Mac", id: "steps-ask", ago: ago)
    }

    private static var work: [Row] {
        [thought(80, "The rows ask for the agent’s mark. The Mac draws the **Run stream** there."), read("ActivityLead", 70),
         search(66), editLead(60), editGlyph(50), command("Run the iPhone tests", "pnpm test:ios", output: tests, 40),
         command("Check the code style", "pnpm lint apps/ios", output: "0 errors, 0 warnings", 10)]
    }

    private static var grouped: [Row] {
        [ask(ago: 120), .agent("I’ll look at how the rows get their mark first.", ago: 115), read("ActivityLead", 110),
         read("PuzzleGlyph", 105), search(100),
         .agent("Two places draw the mark on their own. I’ll give both the same view.", ago: 90), editLead(80), editGlyph(60),
         .agent("Both use one view now. I’ll check them on the iPhone.", ago: 35), runningTests(31)]
    }

    private static var running: [Row] {
        [ask(ago: 120), read("ActivityLead", 110), read("PuzzleGlyph", 105), search(100),
         .agent("Two places draw the mark on their own. I’ll give both the same view.", ago: 90), editLead(80), editGlyph(60),
         runningTests(31)]
    }

    private static var failed: [Row] {
        let errors = "ActivityLead.swift:58\nvalue never used: waiting\n\nPuzzleGlyph.swift:12\nname is not clear: st\n\n2 errors, 0 warnings"
        return [ask(ago: 120), command("Build the app", "pnpm build:ios", output: "Build complete", 110),
                command("Run the iPhone tests", "pnpm test:ios", output: tests, 90),
                command("Check the code style", "pnpm lint apps/ios", output: .string(errors + "\nexit 1"), status: "failed", 60, id: "steps-lint"),
                command("Look at both pictures", "open out/small.png out/large.png", 40),
                command("List the changed files", "git diff --name-only", output: "ActivityLead.swift\nPuzzleGlyph.swift", 30),
                .agent("The old value is not used any more. I’ll take it out and check again.", ago: 20),
                command("Run the checks again", "pnpm lint apps/ios", status: "in_progress", 6)]
    }

    private static var folded: [Row] {
        [ask(ago: 200), .agent("I’ll look at how the rows get their mark first", ago: 190), read("ActivityLead", 180),
         read("PuzzleGlyph", 170), search(160), .agent("Two places draw the mark on their own. I’ll give both the same view.", ago: 150),
         editLead(120), editGlyph(100), runningTests(72)]
    }

    // MARK: Every kind of step

    private static var files: [Row] {
        let picture: CloudJSONValue = ["type": "image", "mimeType": "image/png", "data": .string(dot)]
        let old = (1...88).map { "    let row\($0) = \($0)" }.joined(separator: "\n")
        return [
            thought(80, "The old loader isn’t used any more."), read("RowMetrics", 70),
            .tool("Read", kind: "read", input: ["file_path": "design/home.png"], ago: 68,
                  ["content": [["type": "content", "content": picture]]]),
            editLead(66),
            .tool("Delete", kind: "delete", input: ["path": "apps/ios/App/Design/OldLoader.swift"], ago: 62,
                  ["content": [["type": "diff", "path": "apps/ios/App/Design/OldLoader.swift", "oldText": .string(old), "newText": ""]]]),
            .tool("Move", kind: "move", input: ["path": "apps/ios/App/Design/PuzzleGlyph.swift"], ago: 60),
            command("Run the iPhone tests", "pnpm test:ios", output: tests, 55), search(50),
            .tool("LS", kind: "list", input: ["path": "apps/ios/App"], output: "Design\nSession\nZerosApp.swift", ago: 48),
        ]
    }

    private static var tools: [Row] {
        let todos: [CloudJSONValue] = ["Find the rows", "Give both one view", "Take the Mac’s timing", "Run the tests", "Look at pictures"]
            .enumerated().map { ["content": .string($1), "status": .string($0 < 3 ? "completed" : "pending")] }
        return [
            .tool("WebSearch", kind: "web_search", input: ["query": "SwiftUI Canvas animation"], output: "3 pages", ago: 46),
            .tool("WebFetch", kind: "fetch", input: ["url": "https://developer.apple.com/documentation/swiftui/canvas"],
                  output: "A view type that supports immediate mode drawing.", ago: 44),
            .tool("Task", kind: "background_task", input: ["taskType": "local_agent", "name": "Review the diff"], ago: 42),
            .tool("mcp__linear__get_issue", kind: "mcp", input: ["id": "APP-12"], output: "Use the Run stream for working rows", ago: 40),
            .tool("mcp__zeros__open_pull_request", kind: "mcp", input: ["title": "Use the Run stream"],
                  output: "Opened pull request #1598", ago: 38),
            .tool("Skill", kind: "skill", input: ["skill": "zeros-ui"], output: "Loaded", ago: 36),
            .tool("TodoWrite", kind: "other", input: ["todos": .array(todos)], ago: 34),
            .tool("TaskOutput", kind: "other", input: ["task_ids": ["a", "b"]], output: "Both are done", ago: 32),
        ]
    }

    /// A picture of one point.
    private static let dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    // MARK: One step each

    private static func thought(_ ago: Double, _ text: String) -> Row {
        .raw("text", ["role": "thought", "text": .string(text), "durationMs": 8_000], ago: ago)
    }

    private static func read(_ name: String, _ ago: Double) -> Row {
        .tool("Read", kind: "read", input: ["file_path": .string("apps/ios/App/Design/\(name).swift")],
              output: .string("struct \(name): View {\n    let metrics: RowMetrics\n}"), ago: ago)
    }

    private static func search(_ ago: Double) -> Row {
        .tool("Grep", kind: "search", input: ["pattern": "style: .agent"], output: "ActivityLead.swift\nPuzzleGlyph.swift", ago: ago)
    }

    private static func command(_ words: String, _ line: String, output: CloudJSONValue = "", status: String = "completed",
                                _ ago: Double, id: String = UUID().uuidString.lowercased()) -> Row {
        .tool("Bash", kind: "execute", input: ["command": .string(line), "description": .string(words)], output: output,
              status: status, id: id, ago: ago)
    }

    private static let tests: CloudJSONValue = "✓ ZerosCoreTests   39 passed\n✓ PuzzleVectorTests 12 passed"

    private static func runningTests(_ ago: Double) -> Row {
        let output = """
            Building for iPhone 17…
            ✓ ZerosCoreTests   39 passed
            ✓ PuzzleVectorTests 12 passed
            LaunchTests
              ✓ opens the saved list
              ✓ keeps the place
              … shows a working row
            """
        return command("Run the iPhone tests", "pnpm test:ios --only LaunchTests", output: .string(output), status: "in_progress",
                       ago, id: "steps-tests")
    }

    /// 6 lines came and 2 went.
    private static func editLead(_ ago: Double) -> Row {
        edit("ActivityLead", id: "steps-edit", ago, hunks: [
            hunk(31, ["-  let waiting: Bool", "+  let on: Bool", "   let metrics: RowMetrics"]),
            hunk(57, [" PuzzleGlyph(", "   seed: seed, working: on,", "-  style: waiting ? .stream : .agent,",
                      "+  style: on ? .stream : .agent,", "   size: metrics.glyph)", "+    .frame(width: metrics.lead)",
                      "+    .accessibilityHidden(true)", "+    .accessibilityIdentifier(\"lead\")", "+    .id(seed)"]),
        ])
    }

    /// 9 lines came and 4 went.
    private static func editGlyph(_ ago: Double) -> Row {
        let gone = (1...4).map { "-    let old\($0) = \($0 * 40)" }, come = (1...9).map { "+    let beat\($0) = \($0 * 95)" }
        return edit("PuzzleGlyph", id: "steps-edit-2", ago, hunks: [hunk(12, [" enum Timing {"] + gone + come + [" }"])])
    }

    private static func edit(_ name: String, id: String, _ ago: Double, hunks: [CloudJSONValue]) -> Row {
        .tool("Edit", kind: "edit", input: ["file_path": .string("apps/ios/App/Design/\(name).swift")],
              output: ["structuredPatch": .array(hunks)], id: id, ago: ago)
    }

    private static func hunk(_ line: Int64, _ lines: [String]) -> CloudJSONValue {
        ["oldStart": .integer(line), "newStart": .integer(line), "lines": .array(lines.map { .string($0) })]
    }
}
#endif
