#if DEBUG
import SwiftUI
import ZerosCore

/// The model's menu, Plan and the sheets from "⋯", with the drawings' content: `-composer-lab menu-65` to `menu-74`.
struct ComposerMenuLab: View {
    let name: String
    @State private var menu: ComposerAgentMenu
    @State private var tools = [
        ComposerTool(id: "github", name: "GitHub", state: .connected, words: "Connected"),
        ComposerTool(id: "linear", name: "Linear", state: .needsSignIn, words: "Needs you to sign in"),
        ComposerTool(id: "figma", name: "Figma", state: .off, words: "Off in this chat"),
        ComposerTool(id: "test", name: "Test server", state: .failed, words: "Couldn’t connect"),
    ]
    @State private var usage = Self.filled(124_000)
    @State private var showsSheet: Bool
    /// The last thing asked for that only the app can do.
    @State private var asked = ""
    @State private var text = ""
    @FocusState private var writes: Bool

    init(name: String) {
        self.name = name
        _menu = State(initialValue: Self.sample(name))
        _showsSheet = State(initialValue: name.hasPrefix("menu-73") || name.hasPrefix("menu-74"))
    }

    var body: some View {
        ComposerLabPage { field }
            .sheet(isPresented: $showsSheet) { sheet }
            .onAppear { writes = !showsSheet }
    }

    private var field: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField(menu.isPlan ? "What should the agent plan?" : "Send follow up", text: $text)
                .focused($writes)
                .padding(.horizontal, 16)
                .accessibilityIdentifier("menu-field")
            HStack(spacing: 10) {
                ComposerRoundFace(image: "lucide-plus").composerTouch()
                ComposerModelMenu(menu: menu, choose: choose)
                if menu.isPlan { ComposerPlanChip { choose(ComposerAgentMenu.planOff) } }
                Spacer(minLength: 0)
                ComposerRoundFace(image: "lucide-mic", filled: false).composerTouch()
                ComposerRoundFace(image: "lucide-arrow-up").composerTouch()
            }
            .padding(.horizontal, 10)
        }
        .padding(.top, 14).padding(.bottom, 10)
        .composerCard(corner: ComposerSize.openCorner)
        .padding(.horizontal, ComposerSize.openMargin)
        .overlay(alignment: .top) {
            if !asked.isEmpty {
                Text(verbatim: asked).font(.caption2).foregroundStyle(ZerosColor.quiet).offset(y: -18)
                    .accessibilityIdentifier("menu-asked")
            }
        }
    }

    @ViewBuilder private var sheet: some View {
        switch name {
        case "menu-73-plain":
            ComposerToolsSheet(tools: tools, note: "Claude reports its MCP servers after the next message starts.")
        case "menu-74-empty": ComposerContextSheet(usage: nil)
        case "menu-74":
            ComposerContextSheet(usage: usage, plan: ComposerPlanUsage(agent: "Claude", limits: [
                .init(name: "5 hours", percent: 38, note: "Starts again at 4:00 PM"),
                .init(name: "This week", percent: 91, note: "Starts again on Monday, 9:00 AM"),
            ])) { usage = Self.filled(12_000) }
        default:
            ComposerToolsSheet(tools: tools, toggle: { tool, on in
                change(tool, on ? .connected : .off, on ? "Connected" : "Off in this chat")
            }, signIn: { change($0, .connected, "Connected") }, tryAgain: { change($0, .connecting, "Connecting") })
        }
    }

    private func change(_ tool: ComposerTool, _ state: SessionTool.State, _ words: String) {
        guard let index = tools.firstIndex(of: tool) else { return }
        tools[index] = ComposerTool(id: tool.id, name: tool.name, state: state, words: words)
    }

    private func choose(_ choice: ComposerAgentMenu.Choice) {
        switch choice {
        case .fast(let on): menu.fast = on
        case .agent(let id): asked = "New chat with \(id)"
        case .retry:
            menu.isTryingAgain = true
            Task {
                try? await Task.sleep(for: .seconds(3))
                menu = Self.sample("menu-65")
            }
        case .model, .effort, .mode: menu.now = menu.pick(choice)
        }
    }

    private static func sample(_ name: String) -> ComposerAgentMenu {
        func items(_ names: [String]) -> [ComposerAgentMenu.Item] {
            names.map { .init(id: $0.lowercased(), name: $0) }
        }
        var menu = ComposerAgentMenu(
            now: AgentChoice(agent: "claude", model: "opus 5.6", effort: "high", permissionMode: "bypass"),
            agentName: "Claude Code", models: items(["Fable 5.2", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]))
        if name == "menu-72" {
            menu.models = items(["Opus 5.6"])
            menu.couldntLoad = true
            return menu
        }
        menu.otherAgents = [
            .init(id: "codex", name: "Codex", standing: .startsNewChat),
            .init(id: "cursor", name: "Cursor", standing: name == "menu-71" ? .notSetUp : .startsNewChat),
        ]
        menu.efforts = items(["Low", "Medium", "High", "Max"])
        menu.fast = name == "menu-67"
        menu.modes = [.init(id: "bypass", name: "Full access"), .init(id: "plan", name: "Plan")]
        if name == "menu-69" { menu.now.permissionMode = "plan" }
        return menu
    }

    private static func filled(_ used: Int64) -> SessionUsage {
        var usage = SessionUsage()
        usage.take(.object(["sessionUpdate": .string("usage_update"), "used": .integer(used),
                            "size": .integer(200_000)]))
        return usage
    }
}
#endif
