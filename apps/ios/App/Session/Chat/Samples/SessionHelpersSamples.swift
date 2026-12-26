#if DEBUG
import Foundation
import ZerosCore

extension SessionSample {
    nonisolated static func helpers(_ name: String) -> SessionSample? {
        switch name {
        case "helper-37": SessionSample(messages: oneHelper, live: .working)
        case "helper-page-38": SessionSample(messages: openedHelper, live: .working)
        case "helpers-39": SessionSample(messages: severalHelpers, live: .working)
        case "background-agents-40": SessionSample(messages: backgroundAgents, answers: running(agents))
        case "background-tasks-41", "task-42":
            SessionSample(messages: backgroundCommands, live: .working, answers: running(commands, waiting: true).merging(output) { $1 })
        case "background-both":
            SessionSample(messages: backgroundAgents + commands.map(record),
                          answers: running(agents + commands).merging(output) { $1 })
        default: nil
        }
    }

    // MARK: Helpers

    /// A helper as the server stores it. `took`: seconds, for one that is over.
    private nonisolated static func helper(_ id: String, _ name: String, asked: String, ago: Double, took: Double? = nil,
                                           status: String = "in_progress", input: [String: CloudJSONValue] = [:],
                                           output: CloudJSONValue = .null) -> Message {
        var more: [String: CloudJSONValue] = ["createdAt": .integer(Int64(time(ago: ago))),
                                              "updatedAt": .integer(Int64(time(ago: ago - (took ?? 0))))]
        if let took { more["settledAt"] = .integer(Int64(time(ago: ago - took))) }
        let asking: [String: CloudJSONValue] = ["description": .string(name), "prompt": .string(asked), "subagent_type": "general-purpose"]
        return .tool(name, kind: "subagent", input: asking.merging(input) { $1 }, output: output, status: status, id: id, ago: ago, more)
    }

    /// A step of a helper.
    private nonisolated static func step(of helper: String, _ title: String, kind: String, input: [String: CloudJSONValue],
                                         status: String = "in_progress", ago: Double) -> Message {
        .tool(title, kind: kind, input: input, status: status, ago: ago,
              ["parentToolId": .string(helper), "createdAt": .integer(Int64(time(ago: ago)))])
    }

    private nonisolated static func command(_ words: String, _ command: String, status: String, ago: Double) -> Message {
        .tool(words, kind: "execute", input: ["command": .string(command), "description": .string(words)], status: status, ago: ago,
              ["createdAt": .integer(Int64(time(ago: ago)))])
    }

    private nonisolated static let oneHelper: [Message] = [
        .user("review this before I merge it", ago: 60),
        .agent("I’ll let a second agent read the change with fresh eyes, and run the tests meanwhile.", ago: 52),
        helper("review", "Review the change", asked: reviewing, ago: 42),
        step(of: "review", "Read", kind: "read", input: ["file_path": "apps/ios/App/WorkspaceRow.swift"], ago: 5),
        command("Run the iPhone tests", "pnpm test:ios --only LaunchTests", status: "in_progress", ago: 48),
    ]

    private nonisolated static let reviewing = """
        Read the change of this branch. Look for wrong timing, lost states and text that gets cut off. Answer with a short list.
        """

    private nonisolated static let openedHelper: [Message] = [
        .user("review this before I merge it", ago: 60),
        .agent("I’ll let a second agent read the change with fresh eyes, and run the tests meanwhile.", ago: 52),
        helper("review", "Review the change", asked: reviewing, ago: 42),
        step(of: "review", "Read", kind: "read", input: ["file_path": "App/Design/PuzzleGlyph.swift"], status: "completed", ago: 40),
        step(of: "review", "Read", kind: "read", input: ["file_path": "App/Design/RunStream.swift"], status: "completed", ago: 38),
        step(of: "review", "Read", kind: "read", input: ["file_path": "App/WorkspaceRow.swift"], status: "completed", ago: 36),
        step(of: "review", "List the changed files", kind: "execute",
             input: ["command": "git diff --stat", "description": "List the changed files"], status: "completed", ago: 34),
        .agent("The timing is right. The rest state for Reduce Motion is there too.", ago: 20, ["parentToolId": "review"]),
        step(of: "review", "Check the sizes", kind: "execute", input: ["command": "pnpm sizes", "description": "Check the sizes"], ago: 42),
    ]

    private nonisolated static let severalHelpers: [Message] = [
        .user("check all three apps for the old loader", ago: 110),
        .agent("I’ll look at the three apps at the same time.", ago: 100),
        helper("mac", "Mac", asked: "Look for the old loader in the Mac app.", ago: 91, took: 70, status: "completed",
               output: ["report": "Found 2 places"]),
        helper("iphone", "iPhone", asked: "Look for the old loader in the iPhone app.", ago: 91),
        step(of: "iphone", "Read", kind: "read", input: ["file_path": "App/Design/PuzzleGlyph.swift"], ago: 6),
        helper("android", "Android", asked: "Look for the old loader in the Android app.", ago: 91),
        step(of: "android", "Search", kind: "search", input: ["pattern": "RunStream"], ago: 4),
        helper("website", "Website", asked: "Look for the old loader on the website.", ago: 91, took: 12, status: "failed",
               output: ["message": "Couldn’t find the folder"]),
    ]

    // MARK: In the background

    private nonisolated struct Background: Sendable {
        let id: String
        let type: String
        let name: String
        var command: String?
        let ago: Double
        /// What its helper looks at.
        var looks: (title: String, kind: String, input: [String: CloudJSONValue])?

        var fields: [String: CloudJSONValue] {
            var fields: [String: CloudJSONValue] = ["taskId": .string(id), "taskType": .string(type), "name": .string(name)]
            if let command { fields["command"] = .string(command) }
            return fields
        }
    }

    private nonisolated static let agents = [
        Background(id: "agent-mac", type: "local_agent", name: "Mac", ago: 124,
                   looks: ("Read", "read", ["file_path": "apps/desktop/src/run-stream.tsx"])),
        Background(id: "agent-iphone", type: "local_agent", name: "iPhone", ago: 124,
                   looks: ("Read", "read", ["file_path": "App/Design/PuzzleGlyph.swift"])),
        Background(id: "agent-android", type: "local_agent", name: "Android", ago: 123,
                   looks: ("Search", "search", ["pattern": "RunStream"])),
    ]

    private nonisolated static let commands = [
        Background(id: "task-tests", type: "local_bash", name: "Run all tests", command: "pnpm test:all", ago: 124),
        Background(id: "task-server", type: "local_bash", name: "Start the dev server", command: "pnpm dev", ago: 129),
    ]

    /// The row that says a task runs. While the agent rests, only these rows make the phone listen.
    private nonisolated static func record(_ task: Background) -> Message {
        .tool("Background Task", kind: "background_task", input: task.fields, status: "in_progress", ago: task.ago)
    }

    /// `waiting`: the agent stays for them, as in the frame with the commands, or has answered and gone.
    private nonisolated static func running(_ tasks: [Background], waiting: Bool = false) -> [String: CloudJSONValue] {
        let list = tasks.map { task in
            CloudJSONValue.object(task.fields.merging(["startedAt": .integer(Int64(time(ago: task.ago))),
                                                       "updatedAt": .integer(Int64(time(ago: 1)))]) { $1 })
        }
        return ["AGENT_LOAD_SESSION": ["agentId": "claude", "sessionId": "run", "executionId": "run", "promptActive": false,
                                       "response": ["sessionId": "run", "executionId": "run",
                                                    "backgroundTasks": ["tasks": .array(list), "waiting": .bool(waiting)]]]]
    }

    private nonisolated static let backgroundAgents: [Message] = [
        .user("look for the old loader in all three apps, and tell me meanwhile what the Run stream costs", ago: 140),
        .agent("Three helpers are on their way.", ago: 130),
    ] + agents.flatMap { task in
        [helper("helper-" + task.id, task.name, asked: "Look for the old loader in this app.", ago: task.ago,
                input: ["run_in_background": true], output: ["status": "async_launched", "agentId": .string(task.id)]),
         record(task)]
            + (task.looks.map { [step(of: "helper-" + task.id, $0.title, kind: $0.kind, input: $0.input, ago: 5)] } ?? [])
    } + [
        .agent("The Run stream redraws ten times a second and only its own square. In a list with twelve working rows it stays smooth.",
               ago: 90, ["phase": "final_answer"]),
    ]

    private nonisolated static let backgroundCommands: [Message] = [
        .user("start the dev server and run the long tests too", ago: 140),
    ] + commands.flatMap { task in
        [.tool(task.name, kind: "execute",
               input: ["command": .string(task.command ?? ""), "description": .string(task.name), "run_in_background": true], ago: task.ago),
         record(task)]
    } + [
        .agent("Both are running. The server is up, and I’ll tell you when the tests are through.", ago: 118),
    ]

    private nonisolated static let output: [String: CloudJSONValue] = [
        "AGENT_BACKGROUND_TASK_OUTPUT task-tests": ["taskId": "task-tests", "totalBytes": 260, "truncated": false, "output": """
            packages/protocol
            \u{1b}[32m✓\u{1b}[39m 214 passed
            packages/core
            \u{1b}[32m✓\u{1b}[39m 388 passed
            apps/control-plane
            \u{1b}[32m✓\u{1b}[39m 1,002 passed
            apps/desktop
            \u{1b}[32m✓\u{1b}[39m composer        61
            \u{1b}[32m✓\u{1b}[39m transcript     118
            \u{1b}[32m✓\u{1b}[39m queue           44
            … settings
            """],
        "AGENT_BACKGROUND_TASK_OUTPUT task-server": ["taskId": "task-server", "totalBytes": 0, "truncated": false, "output": ""],
        "AGENT_STOP_BACKGROUND_TASK task-tests": ["taskId": "task-tests", "accepted": true],
    ]
}
#endif
