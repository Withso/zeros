import SwiftUI
import ZerosCore

/// The agent's mark in a quiet 26pt tile, coloured as the Mac colours each agent, and grey for one not set up, as on
/// the board. Hidden from VoiceOver: the name beside it says which agent it is.
struct AgentTile: View {
    let agent: String
    var dimmed = false
    @ScaledMetric(relativeTo: .body) private var side = 26.0

    var body: some View {
        Image("lucide-sparkle")
            .font(.footnote)
            .foregroundStyle(tone)
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(0.07), in: .rect(cornerRadius: 8))
            .accessibilityHidden(true)
    }

    private var tone: Color {
        if dimmed { return ZerosColor.quiet }
        switch agent {
        case "claude": return Color("orange-text")
        case "codex": return Color("green-text")
        default: return ZerosColor.ink
        }
    }
}

/// Agent and model in one short sheet, as on the New workspace board. Only what the workspace offers can be picked; an
/// agent the organization hasn't set up for this workspace is listed but can't be chosen. Effort and mode aren't offered
/// here: a message keeps those of the chat's last run, and a new workspace starts with the workspace's defaults.
struct AgentSheet: View {
    let options: CloudAgentOptions
    @State var choice: AgentChoice
    /// The agent this chat started with. Another agent needs a new session.
    let savedAgent: String?
    let pick: (AgentChoice) -> Void
    @Environment(\.dismiss) private var dismiss

    init(options: CloudAgentOptions, choice: AgentChoice, savedAgent: String?, pick: @escaping (AgentChoice) -> Void) {
        self.options = options
        _choice = State(initialValue: choice)
        self.savedAgent = savedAgent
        self.pick = pick
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if let saved = options.agent(choice.agent), savedAgent != nil {
                        row(Self.name(saved), selected: true, id: "agent-\(saved.id)", agent: saved.id, last: true) {}
                    } else {
                        let unoffered = options.unofferedAgents
                        ForEach(options.offeredAgents, id: \.id) { agent in
                            row(Self.name(agent), selected: agent.id == choice.agent, id: "agent-\(agent.id)", agent: agent.id,
                                last: unoffered.isEmpty && agent.id == options.offeredAgents.last?.id) {
                                choose(AgentChoice(agent: agent.id, model: "", permissionMode: choice.permissionMode))
                            }
                        }
                        // Listed but dimmed, with why under the name, as on the board.
                        ForEach(unoffered, id: \.id) { agent in
                            HStack(spacing: 14) {
                                AgentTile(agent: agent.id, dimmed: true)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(Self.name(agent)).foregroundStyle(ZerosColor.secondary)
                                    Text("Not set up").boardFont(14).foregroundStyle(ZerosColor.quiet)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(minHeight: 40)
                            .boardRow(last: agent.id == unoffered.last?.id, vertical: 6)
                        }
                    }
                } header: {
                    BoardSectionTitle(title: "Agent", top: 4, bottom: 2)
                } footer: {
                    if savedAgent != nil {
                        Text("A session keeps the agent it started with.").font(.footnote).foregroundStyle(ZerosColor.secondary)
                            .padding(.horizontal, 20).padding(.top, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .listRowInsets(EdgeInsets())
                    }
                }
                if let agent = options.agent(choice.agent) {
                    Section {
                        ForEach(agent.models, id: \.id) { model in
                            // "Opus 5.5" beside the agent, as on the board.
                            row(AgentNames.model(model.label, agentName: agent.name), selected: model.id == choice.model,
                                id: "model-\(model.id)", last: model.id == agent.models.last?.id) {
                                choose(AgentChoice(agent: choice.agent, model: model.id, effort: choice.effort,
                                                   permissionMode: choice.permissionMode))
                            }
                        }
                    } header: { BoardSectionTitle(title: "Model", top: 16, bottom: 2) }
                }
            }
            .accessibilityIdentifier("agent-sheet")
            .pickerSheet("Agent") { dismiss() }
        }
        // One short sheet, as on the board; it still opens fully for a long list or large text.
        .presentationDetents([.fraction(0.7), .large])
        // A refresh while the sheet is open can retire the model shown; show what the next message will use.
        .onChange(of: options) { _, latest in
            if let next = latest.choice(preferring: choice, keepingAgent: savedAgent), next != choice { choice = next }
        }
    }

    /// The agent by its full name, as on the board: "Claude Code".
    private static func name(_ agent: CloudAgentOptions.Agent) -> String {
        AgentNames.product(agentID: agent.id, name: agent.name)
    }

    private func choose(_ preferred: AgentChoice) {
        guard let next = options.choice(preferring: preferred, keepingAgent: savedAgent) else { return }
        choice = next
        pick(next)
    }

    /// A 52pt row, as on the board: the agent's tile, the name and the tick, with a hairline between rows.
    private func row(_ title: String, selected: Bool, id: String, agent: String? = nil, last: Bool = false,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                if let agent { AgentTile(agent: agent) }
                Text(verbatim: title).foregroundStyle(ZerosColor.ink)
                Spacer()
                PickerCheck(selected: selected)
            }
            .frame(minHeight: 40)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(id)
        .boardRow(last: last, vertical: 6)
    }
}
