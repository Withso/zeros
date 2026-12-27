import Foundation

/// A row of the "/" list.
public struct SlashCommand: Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable { case command, skill }

    /// Without the slash.
    public let name: String
    public let description: String
    public let kind: Kind
    /// What it takes after its name, when it takes something: "<pull request>".
    public let hint: String?

    public init(name: String, description: String, kind: Kind = .command, hint: String? = nil) {
        self.name = name
        self.description = description
        self.kind = kind
        self.hint = hint
    }

    public var id: String { kind.rawValue + ":" + name }

    /// The letters of the name to mark for the words typed, counted in UTF-16.
    public func matches(_ query: String) -> [Int] {
        let folded = name.lowercased()
        guard folded.utf16.count == name.utf16.count else { return [] }
        return PathRanking.matches(SlashCommands.normalized(query), name: folded, fuzzy: false) ?? []
    }

    /// What Claude says this chat can do, from an `available_commands_update`. Nil for any other update.
    public static func live(_ update: CloudJSONValue) -> [SlashCommand]? {
        guard update["sessionUpdate"]?.string == "available_commands_update",
              let commands = update["availableCommands"]?.array else { return nil }
        return commands.compactMap { command in
            guard let name = command["name"]?.string, !name.isEmpty else { return nil }
            return SlashCommand(name: name, description: command["description"]?.string ?? "",
                                kind: command["kind"]?.string == "skill" ? .skill : .command,
                                hint: command["input"]?["hint"]?.string)
        }
    }
}

/// A skill of the repository or of the workspace's agent. The workspace also sends each skill's whole text, which the
/// phone has no use for.
public struct WorkspaceSkill: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String

    public init(id: String, name: String, description: String) {
        self.id = id
        self.name = name
        self.description = description
    }

    /// From the answer to `skills.list`.
    static func list(_ answer: CloudJSONValue) throws -> [WorkspaceSkill] {
        guard let skills = answer["skills"]?.array else { throw UnreadableList() }
        return skills.compactMap { skill in
            guard let id = skill["id"]?.string, !id.isEmpty else { return nil }
            return WorkspaceSkill(id: id, name: skill["name"]?.string ?? id,
                                  description: skill["description"]?.string ?? "")
        }
    }
}

/// What choosing a row does.
public enum SlashChoice: Sendable, Equatable {
    /// It stands in the sentence and goes to the agent as words.
    case pill(ComposerPill)
    /// The app does it, and nothing is sent.
    case action(Action)

    public enum Action: Sendable, Equatable {
        case compact
        /// Clear: a new chat with the same agent and settings. The old one is put away and can be opened again.
        case newChat
        case chooseModel, showTools
        /// Turns Plan mode or Fast on, or off again.
        case plan, fast
        /// The highest effort.
        case ultracode

        /// A wrong tap must not compact or clear a chat, so the Mac writes these two into the field and runs them on
        /// Send.
        public var waitsForSend: Bool { self == .compact || self == .newChat }
    }
}

/// The "/" list for a chat in Cloud, put together as the Mac does (builtin-commands.ts): each agent's own commands,
/// the skills of the workspace, and what Claude says it can do in this chat.
public enum SlashCommands {
    public enum Tab: Sendable, CaseIterable {
        case all, commands, skills

        public var title: String {
            switch self {
            case .all: "All"
            case .commands: "Commands"
            case .skills: "Skills"
            }
        }

        public var nothingFound: String { self == .skills ? "No skills match." : "No commands match." }

        public func shows(_ command: SlashCommand) -> Bool {
            switch self {
            case .all: true
            case .commands: command.kind == .command
            case .skills: command.kind == .skill
            }
        }
    }

    /// Every row, in the order of the alphabet. A name listed twice is the live one's, then the skill's. Codex can have
    /// a command and a skill of one name, and shows both.
    public static func list(agent: String, skills: [WorkspaceSkill] = [], live: [SlashCommand] = []) -> [SlashCommand] {
        let isCodex = CloudAgentID(rawValue: agent) == .codex
        func key(_ command: SlashCommand) -> String { isCodex ? command.id : command.name }

        let known = builtIn(agent)
        let found = skills.map {
            SlashCommand(name: $0.id, description: $0.description.isEmpty ? $0.name : $0.description, kind: .skill)
        } + live
        let foundNames = Set(found.map(\.name))
        let base = isCodex ? known.filter { !foundNames.contains($0.name) } : known
        let rows = Dictionary((base + found).map { (key($0), $0) }, uniquingKeysWith: { $1 }).values

        return rows.filter { worksHere($0, agent: agent) }.map { command in
            // The app does these itself, so its own words describe them.
            guard !(isCodex && command.kind == .skill), action(command.name, agent: agent) != nil,
                  let own = known.first(where: { $0.name == command.name }) else { return command }
            return SlashCommand(name: command.name, description: own.description, kind: command.kind,
                                hint: command.hint)
        }
        .sorted { $0.name == $1.name ? $0.kind == .command && $1.kind == .skill : $0.name.precedes($1.name) }
    }

    /// The rows whose name holds the words typed, those that hold them earliest first.
    public static func search(_ commands: [SlashCommand], _ query: String, limit: Int = 50) -> [SlashCommand] {
        let query = normalized(query)
        guard !query.isEmpty else { return Array(commands.prefix(limit)) }
        return commands.compactMap { command in
            PathRanking.index(of: query, in: command.name.lowercased()).map { (command, $0) }
        }
        .sorted { $0.1 < $1.1 }.prefix(limit).map(\.0)
    }

    public static func choice(_ command: SlashCommand, agent: String) -> SlashChoice {
        if command.kind == .command, let action = action(command.name, agent: agent) { return .action(action) }
        return .pill(ComposerPill(kind: command.kind == .skill ? .skill : .command, value: command.name))
    }

    /// The action a message asks for when it is nothing but a command: "/compact", typed or chosen. With anything you
    /// bring, or with more words, it is a message like any other.
    public static func action(sending text: ComposerText, agent: String) -> SlashChoice.Action? {
        guard text.pills.allSatisfy({ $0.kind == .command }) else { return nil }
        let words = text.sent.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.hasPrefix("/") ? action(String(words.dropFirst()), agent: agent) : nil
    }

    static func normalized(_ query: String) -> String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func action(_ name: String, agent: String) -> SlashChoice.Action? {
        switch (CloudAgentID(rawValue: agent), name) {
        case (.claude, "compact"), (.codex, "compact"): .compact
        case (.claude, "clear"): .newChat
        case (.claude, "plan"): .plan
        case (.claude, "fast"): .fast
        case (.claude, "ultracode"): .ultracode
        case (.codex, "model"): .chooseModel
        case (.codex, "mcp"): .showTools
        default: nil
        }
    }

    /// Commands that need Claude's own terminal, which only the Mac has.
    private static let terminalCommands: Set = [
        "mcp", "agents", "hooks", "memory", "permissions", "plugins", "config", "doctor", "login", "logout",
        "terminal-setup",
    ]

    /// Leaves out what a phone can't do in Cloud: Claude's terminal commands and its extra folders, which are folders
    /// of a Mac; Codex's goals; and compacting with Cursor, which the workspace can't do. A skill of such a name works.
    private static func worksHere(_ command: SlashCommand, agent: String) -> Bool {
        guard command.kind == .command else { return true }
        return switch CloudAgentID(rawValue: agent) {
        case .claude: command.name != "add-dir" && !terminalCommands.contains(command.name)
        case .codex: command.name != "goal"
        case .cursor: command.name != "compact"
        case nil: true
        }
    }

    /// What each agent can do before a session says so, in the Mac's words. Rows that `worksHere` leaves out aren't
    /// listed.
    private static func builtIn(_ agent: String) -> [SlashCommand] {
        let commands: KeyValuePairs = switch CloudAgentID(rawValue: agent) {
        case .claude: [
            "init": "Generate a CLAUDE.md with codebase documentation",
            "compact": "Summarize the conversation to free up context",
            "clear": "Start a new session with empty context; "
                + "previous session stays on disk (reopen the chat to resume)",
            "review": "Review a pull request",
            "pr-comments": "Show comments from a GitHub pull request",
            "model": "Change the active model",
            "context": "Visualize current context usage",
            "security-review": "Review changes for vulnerabilities",
            "help": "Show available commands",
        ]
        case .codex: [
            "compact": "Summarize the conversation to preserve context",
            "review": "Review the working tree for issues",
            "model": "Open the model picker",
            "mcp": "Show MCP servers in Tools",
        ]
        case .cursor: [
            "plan": "Switch to Plan mode to design before coding",
            "ask": "Switch to Ask mode for read-only exploration",
            "model": "Set or list available models",
            "new-chat": "Start a new chat session",
            "resume": "Resume a previous chat",
            "compress": "Summarize the conversation to free context",
            "usage": "View usage stats",
            "help": "Show help",
        ]
        case nil: [:]
        }
        let own = commands.map { SlashCommand(name: $0.key, description: $0.value) }
        let charts = SlashCommand(name: "visualize", description: "Build interactive charts, diagrams and reports",
                                  kind: .skill)
        return own.isEmpty ? [] : own + [charts]
    }
}
