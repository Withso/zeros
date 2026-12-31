import Observation
import ZerosCore

/// One reading, kept as long as the phone keeps this chat. It belongs to the model
/// that ran, even when a different one has been picked for the next message.
@MainActor @Observable
final class SessionContextReadings {
    private let chat: String
    private var choice: AgentChoice?
    private var reading: SessionUsage?
    private var execution: String?
    private var commandAgent: String?
    private var advertised: [SlashCommand] = []
    private(set) var turnID: String?
    private var compacting: String?
    private var completed: String?

    init(chat: String) { self.chat = chat }

    func usage(for current: AgentChoice?) -> SessionUsage? {
        guard let current, choice?.agent == current.agent, choice?.model == current.model else { return nil }
        return reading
    }

    func commands(for agent: String) -> [SlashCommand] {
        commandAgent == agent ? advertised : []
    }

    func clearCommands() {
        commandAgent = nil
        advertised = []
    }

    func opened(_ id: String) {
        guard id != execution else { return }
        clearCommands()
        execution = id
        turnID = nil
        reading = nil
        completed = nil
        compacting = nil
    }

    func compacted(_ call: String) {
        // Live updates and the saved history can report the same completion.
        guard call != completed else { return }
        completed = call
        reading = nil
        compacting = nil
    }

    func take(_ news: WorkspaceNews, for choiceForTurn: @autoclosure () -> AgentChoice?) {
        guard case let .session(id, update, source, run) = news, id == chat, let run else { return }
        let event = update["sessionUpdate"]?.text
        if execution == nil || event == "turn_state" && update["state"] == .string("running") { opened(run) }
        guard execution == run else { return }
        switch event {
        case "turn_state":
            if update["state"] == .string("running") { turnID = update["turnId"]?.text }
            else if update["turnId"]?.text == turnID { turnID = nil }
        case "available_commands_update":
            guard let source, !run.isEmpty, let commands = SlashCommand.live(.object(update)) else { return }
            commandAgent = source
            advertised = commands
        case "usage_update":
            guard let agent = choiceForTurn(), source == agent.agent, !agent.model.isEmpty else { return }
            var usage = usage(for: agent) ?? SessionUsage()
            usage.take(.object(update))
            choice = agent
            reading = usage
        case "tool_call", "tool_call_update":
            guard let tool = update["toolCallId"]?.text, update["parentToolId"]?.text == nil else { return }
            if update["kind"] == .string("compaction") { compacting = tool }
            guard compacting == tool else { return }
            if update["status"] == .string("completed") { compacted(tool) }
            if update["status"] == .string("failed") { compacting = nil }
        default: break
        }
    }
}
