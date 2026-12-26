import Foundation
import ZerosCore

/// What a workspace says goes on in the background of one chat. Each word of it replaces the one before.
nonisolated struct SessionTaskList: Equatable, Sendable {
    var tasks: [SessionTask] = []
    /// The agent has nothing else to do than wait for them.
    var waiting = false

    init(tasks: [SessionTask] = []) { self.tasks = tasks }

    /// From `{tasks: […], waiting, activity}`, as it stands in the answer to a load and in an update. One without an id
    /// can't be opened or stopped, so it isn't shown.
    init(_ value: CloudJSONValue?) {
        guard case .array(let items)? = value?.objectValue?["tasks"] else { return }
        var seen = Set<String>()
        tasks = items.compactMap(SessionTask.init).filter { seen.insert($0.id).inserted }
        waiting = value?.objectValue?["waiting"] == .bool(true) && !tasks.isEmpty
    }

    /// The new list, when this update of a session is about its background tasks.
    init?(update: [String: CloudJSONValue]) {
        guard update["sessionUpdate"]?.text == "background_tasks_update" else { return nil }
        self.init(.object(update))
    }
}

/// The answer to `AGENT_LOAD_SESSION`: the chat's run, and what goes on beside it.
nonisolated struct SessionRun: Equatable, Sendable {
    let executionID: String?
    let list: SessionTaskList

    init(_ answer: CloudJSONValue) {
        let whole = answer.objectValue ?? [:], response = whole["response"]?.objectValue ?? [:]
        executionID = [whole["executionId"], response["executionId"], whole["sessionId"]].lazy.compactMap { $0?.text }
            .first { !$0.isEmpty }
        list = SessionTaskList(response["backgroundTasks"])
    }
}

nonisolated extension SessionTask {
    init?(_ value: CloudJSONValue) {
        guard let fields = value.objectValue, let id = fields["taskId"]?.text, !id.isEmpty else { return nil }
        func words(_ key: String) -> String? {
            fields[key]?.text.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
        }
        let command = words("command")
        let kind: Kind = switch fields["taskType"]?.text {
        case "local_agent": .agent
        case "local_workflow": .workflow
        case "scheduled_wakeup": .wakeup
        // A command, also when Claude leaves the type out, or names a new one.
        default: words("subagentType") != nil && command == nil ? .agent : .command
        }
        self.init(id: id, kind: kind, name: words("name") ?? command ?? String(localized: "Background task"),
                  command: command, startedAt: fields["startedAt"]?.milliseconds, summary: words("summary"),
                  lastTool: words("lastToolName"), dueAt: fields["scheduledFor"]?.milliseconds)
    }

    /// What it is called: the command where that is short enough to read, else the agent's own words for it. The whole
    /// command always stands on top of its output.
    var title: String {
        guard let command, !command.contains(where: \.isNewline), command.count <= 40 else { return name }
        return command
    }

    /// It prints something that can be read. Helpers and workflows don't.
    var hasOutput: Bool { kind == .command }

    /// A planned wake-up belongs to the chat's agent: only stopping the chat takes it back.
    var canStop: Bool { kind != .wakeup }
}
