import Foundation

/// The rows of the card above the field: the helpers and commands that go on while you talk with the agent.
nonisolated struct SessionBackgroundRows: Equatable, Sendable {
    struct Row: Identifiable, Equatable, Sendable {
        enum Opens: Equatable, Sendable {
            /// The helper's own page.
            case helper(String)
            /// What the task prints, and its stop.
            case task(String)
            /// A planned wake-up has nothing to show yet.
            case nothing
        }
        let id: String
        let name: String
        let line: String
        let since: Int?
        let opens: Opens
    }

    var agents: [Row] = []
    var tasks: [Row] = []

    var isEmpty: Bool { agents.isEmpty && tasks.isEmpty }
    var ids: [String] { (agents + tasks).map(\.id) }
    /// The helpers among them that the chat has, too.
    var helpers: Set<String> {
        Set(agents.compactMap { row in if case .helper(let id) = row.opens { id } else { nil } })
    }

    init() {}

    /// The workspace's list decides what goes on: a stored helper can say so long after its run has gone. Only one that
    /// isn't among the tasks by an id, as with Codex, is taken at its own word, while the chat has a run. `awaits`: the list
    /// hasn't come yet, so every one is.
    init(helpers: [String: SessionHelper], tasks list: [SessionTask], run: SessionBackground.Run, awaits: Bool = false) {
        let known = Dictionary(helpers.values.compactMap { helper in helper.taskID.map { ($0, helper) } }) { first, _ in first }
        for task in list {
            if task.kind == .agent { agents.append(Self.agent(task, known[task.id])) } else { tasks.append(Self.task(task)) }
        }
        guard run == .live || awaits else { return }
        let others = helpers.values.filter { $0.inBackground && $0.state == .running && ($0.taskID == nil || awaits) }
        agents += others.sorted { ($0.startedAt ?? .max, $0.id) < ($1.startedAt ?? .max, $1.id) }.map { helper in
            Row(id: helper.taskID ?? helper.id, name: helper.name, line: helper.line ?? SessionHelperWords.state(.running),
                since: helper.startedAt, opens: .helper(helper.id))
        }
    }

    private static func agent(_ task: SessionTask, _ helper: SessionHelper?) -> Row {
        Row(id: task.id, name: helper?.name ?? task.name,
            line: helper?.line ?? task.summary.map(oneLine) ?? SessionHelperWords.state(.running),
            since: task.startedAt ?? helper?.startedAt, opens: helper.map { .helper($0.id) } ?? .task(task.id))
    }

    private static func task(_ task: SessionTask) -> Row {
        if task.kind == .wakeup {
            let time = task.dueAt.map { Date(timeIntervalSince1970: Double($0) / 1000).formatted(date: .omitted, time: .shortened) }
            return Row(id: task.id, name: task.title, line: time.map { String(localized: "Starts at \($0)") } ?? String(localized: "Planned"),
                       since: nil, opens: .nothing)
        }
        let line = task.kind == .workflow ? task.summary.map(oneLine) : nil
        return Row(id: task.id, name: task.title, line: line ?? String(localized: "Running"), since: task.startedAt,
                   opens: .task(task.id))
    }

    private static func oneLine(_ text: String) -> String { text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text }
}

extension SessionModel {
    var backgroundRows: SessionBackgroundRows {
        SessionBackgroundRows(helpers: chat.page?.helpers ?? [:], tasks: chat.tasks, run: chat.background.run, awaits: awaitsTasks)
    }
}
