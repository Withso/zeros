import Foundation
import ZerosCore

/// What the menu beside + shows: the agent's models, the other agents, and how the model works.
nonisolated struct ComposerAgentMenu: Equatable, Sendable {
    struct Item: Equatable, Sendable {
        let id: String
        let name: String
    }

    struct OtherAgent: Equatable, Sendable {
        enum Standing: Sendable {
            /// Nothing is sent yet, so the new chat itself takes it.
            case ready
            case startsNewChat
            case notSetUp
        }

        let id: String
        let name: String
        let standing: Standing
    }

    enum Choice: Equatable, Sendable {
        case model(String), effort(String), fast(Bool), mode(String), agent(String)
        /// Read the models again.
        case retry
    }

    /// What the next message runs with; the menu ticks it.
    var now: AgentChoice
    var agentName: String
    var models: [Item]
    var otherAgents: [OtherAgent] = []
    var efforts: [Item] = []
    /// Nil while the model hasn't it, or the workspace doesn't say.
    var fast: Bool?
    var modes: [Item] = []
    var couldntLoad = false
    var isTryingAgain = false

    /// What stands beside +: "Opus 5.6", or the agent's name while nobody has said which model.
    var name: String {
        models.first { $0.id == now.model }?.name ?? (now.model.isEmpty ? agentName : AgentNames.model(id: now.model))
    }

    var isPlan: Bool { now.permissionMode == CloudPromptPermissionMode.plan.rawValue }

    /// What the × on "Plan" chooses.
    static let planOff = Choice.mode(CloudPromptPermissionMode.bypass.rawValue)

    /// The pick after a choice. What the workspace doesn't offer together, such as this effort with another model,
    /// `CloudAgentOptions.choice` puts right.
    func pick(_ choice: Choice) -> AgentChoice {
        var next = now
        switch choice {
        case .model(let id):
            if next.model != id { next.speed = nil }
            next.model = id
        case .effort(let id): next.effort = id
        case .mode(let id): next.permissionMode = id
        case .agent(let id): next = AgentChoice(agent: id, model: "", permissionMode: now.permissionMode)
        case .fast(let on): if fast != nil { next.speed = on ? .fast : .off }
        case .retry: break
        }
        return next
    }
}

extension ComposerAgentMenu {
    /// `wanted` is your pick, or else what the chat last ran with. `savedAgent` is the agent the chat began with, nil
    /// before its first message. A chat with neither stays at the choice of agent.
    /// An edit has its own choice. The original agent still tells us which choices start a new chat.
    init?(_ options: CloudAgentOptions?, wanted: AgentChoice?, savedAgent: String?, edit: AgentChoice? = nil,
          couldntLoad: Bool = false, isTryingAgain: Bool = false) {
        let selected = wanted != nil || savedAgent != nil
        let resolved = selected ? options?.requested(wanted, keeping: savedAgent) : nil
        let now = edit ?? resolved ?? wanted ?? AgentChoice(agent: savedAgent ?? "", model: "", permissionMode: "")
        let agent = options?.agent(now.agent), model = options?.model(now), short = agent?.name ?? now.agent
        self.now = now
        if model?.supportsFast == true || (options == nil && now.speed == .fast) { fast = now.speed == .fast }
        agentName = now.agent.isEmpty ? String(localized: "Agent") : AgentNames.product(agentID: now.agent, name: short)
        models = agent?.models.map { Item(id: $0.id, name: AgentNames.model($0.label, agentName: short)) } ?? []
        if options == nil, !now.model.isEmpty {
            models.insert(Item(id: now.model, name: AgentNames.model(id: now.model)), at: 0)
        }
        efforts = model?.effortLevels.map { Item(id: $0, name: Self.effort($0, agent: now.agent)) } ?? []
        // A mode this version doesn't know can't be sent.
        modes = options?.permissionModes.filter { CloudPromptPermissionMode(rawValue: $0.id) != nil }
            .map { Item(id: $0.id, name: $0.label) } ?? []
        let offered = options?.offeredAgents ?? [], unoffered = options?.unofferedAgents ?? []
        otherAgents = (offered + unoffered).filter { $0.id != now.agent }.map { agent in
            let here = savedAgent == nil || savedAgent == agent.id
            return OtherAgent(id: agent.id, name: AgentNames.product(agentID: agent.id, name: agent.name),
                              standing: !offered.contains(agent) ? .notSetUp : here ? .ready : .startsNewChat)
        }
        self.couldntLoad = couldntLoad && options == nil
        self.isTryingAgain = isTryingAgain
    }

    /// The Mac's names. A level this version doesn't know has the server's.
    private static func effort(_ level: String, agent: String) -> String {
        switch level {
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Extra High")
        case "max": String(localized: "Max")
        case "ultracode" where agent == CloudAgentID.codex.rawValue: String(localized: "Ultra")
        case "ultracode": String(localized: "Ultracode")
        case "persistent": String(localized: "Persistent")
        default: level
        }
    }
}
