import Foundation

/// How the app names agents and models, as the boards do: the New workspace chip's "Claude · Opus 5.5", the Agent
/// sheet's "Claude Code" and "Opus 5.5", and the start of a session's "Claude Code · Opus 5.5".
public enum AgentNames {
    /// The agent's full name, as the Mac's pickers and the start of a session show it. The server's own `name` is the
    /// short one, for chips.
    public static func product(agentID: String, name: String) -> String {
        switch CloudAgentID(rawValue: agentID) {
        case .some(.claude): "Claude Code"
        case .some(.codex): "Codex"
        case .some(.cursor): "Cursor"
        case .none: name
        }
    }

    /// A model's label without its agent's name in front: Claude's "Claude Opus 5.5" reads "Opus 5.5" beside the agent.
    /// A label that names another maker keeps it, as Cursor's "Claude Opus 5.5" does.
    public static func model(_ label: String, agentName: String) -> String {
        let prefix = agentName + " "
        guard !agentName.isEmpty, label.hasPrefix(prefix), label.count > prefix.count else { return label }
        return String(label.dropFirst(prefix.count))
    }

    /// The New workspace chip's words: the agent's short name and its model, "Claude · Opus 5.5".
    public static func chip(agentName: String, modelLabel: String) -> String {
        let model = model(modelLabel, agentName: agentName)
        return agentName.isEmpty ? model : agentName + " · " + model
    }

    /// A readable name for a model id that no list names, such as a chat's saved "claude-opus-5-5": "Opus 5.5". A larger
    /// context ("[1m]") is the same model. Other makers' ids read as they are.
    public static func model(id: String) -> String {
        let base = String(id.prefix { $0 != "[" })
        guard base.hasPrefix("claude-") else { return base }
        let parts = base.dropFirst("claude-".count).split(separator: "-")
        // "claude-3-5-sonnet-20241022" names its family after the version; a date is never part of the version.
        let family = parts.first { $0.first?.isLetter == true }
        let version = parts.filter { part in part.count <= 2 && part.allSatisfy(\.isNumber) }
        guard let family, !version.isEmpty else { return base }
        return family.prefix(1).uppercased() + family.dropFirst() + " " + version.joined(separator: ".")
    }
}
