import SwiftUI
import UIKit
import ZerosCore

/// The model's name beside +, and Apple's menu behind it: the agent's models first, the other agents, effort, speed and
/// mode one step deeper. You can set several of those at once, so their choices leave the menu open.
struct ComposerModelMenu: View {
    let menu: ComposerAgentMenu
    /// Each time this goes up, the menu opens by itself.
    var openings = 0
    let choose: (ComposerAgentMenu.Choice) -> Void

    var body: some View {
        HStack(spacing: 5) {
            Text(verbatim: menu.name).boardFont(15).lineLimit(1)
            if menu.fast == true { Image("lucide-zap").boardFont(12) }
            Image("lucide-chevron-down").boardFont(11).foregroundStyle(ZerosColor.quiet)
        }
        .foregroundStyle(ZerosColor.secondary)
        .accessibilityHidden(true)
        .composerChip()
        // Apple's button shows nothing itself: its own words would go away while the menu is open.
        .overlay { ModelMenuButton(menu: menu, openings: openings, choose: choose) }
        .composerChipRow()
    }
}

/// Says that Plan is on. A tap turns it off.
struct ComposerPlanChip: View {
    let remove: () -> Void

    var body: some View {
        Button(action: remove) {
            HStack(spacing: 6) {
                Text("Plan").boardFont(15).foregroundStyle(ZerosColor.ink)
                Image("lucide-x").boardFont(11).foregroundStyle(ZerosColor.quiet)
            }
            .fixedSize()
            .padding(.horizontal, 10)
            .frame(minHeight: 30)
            .overlay { Capsule().strokeBorder(Color("bg5"), lineWidth: 1) }
            .composerChip()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Turn Plan off")
        .accessibilityIdentifier("plan-chip")
        .composerChipRow()
    }
}

private extension View {
    /// High enough to touch.
    func composerChip() -> some View { frame(minHeight: ComposerSize.touch).contentShape(.rect) }

    /// The row counts what you see, as with the round buttons beside it, and the words stop growing where it is full.
    func composerChipRow() -> some View {
        padding(.vertical, (ComposerSize.button - ComposerSize.touch) / 2).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

private struct ModelMenuButton: UIViewRepresentable {
    let menu: ComposerAgentMenu
    let openings: Int
    let choose: (ComposerAgentMenu.Choice) -> Void

    final class Shown {
        var menu: ComposerAgentMenu?
        var openings: Int
        init(_ openings: Int) { self.openings = openings }
        var choose: (ComposerAgentMenu.Choice) -> Void = { _ in }
    }

    func makeCoordinator() -> Shown { Shown(openings) }

    func makeUIView(context: Context) -> StayingMenuButton {
        let button = StayingMenuButton()
        button.showsMenuAsPrimaryAction = true
        button.preferredMenuElementOrder = .fixed
        button.accessibilityLabel = String(localized: "Agent and model")
        button.accessibilityIdentifier = "model-menu"
        return button
    }

    func updateUIView(_ button: StayingMenuButton, context: Context) {
        let shown = context.coordinator
        shown.choose = choose
        if shown.openings != openings {
            shown.openings = openings
            // Once the list that asked for it is gone.
            Task { button.performPrimaryAction() }
        }
        guard shown.menu != menu else { return }
        shown.menu = menu
        button.accessibilityValue = menu.fast == true ? menu.name + ", " + String(localized: "Fast") : menu.name
        button.show(menu.appleMenu { shown.choose($0) })
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: StayingMenuButton, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions()
    }
}

@MainActor private extension ComposerAgentMenu {
    /// Every menu in it has an identifier: by that an open one is changed in its place.
    func appleMenu(_ choose: @escaping (Choice) -> Void) -> UIMenu {
        if now.agent.isEmpty {
            return UIMenu(identifier: .init("agent"), children: couldntLoad ? tryAgain(choose) : others(choose))
        }
        return UIMenu(identifier: .init("agent"), children: [
            section("models", title: agentName, models.map { model in
                row(model.name, on: model.id == now.model, stays: false) { choose(.model(model.id)) }
            }),
            section("more", couldntLoad ? tryAgain(choose) : deeper(choose)),
        ])
    }

    private func deeper(_ choose: @escaping (Choice) -> Void) -> [UIMenuElement] {
        let speeds = fast.map { fast in
            [row(String(localized: "Normal"), on: !fast) { choose(.fast(false)) },
             row(String(localized: "Fast"), String(localized: "Uses more of your plan"), on: fast) {
                 choose(.fast(true))
             }]
        }
        return [
            page("Other agents", "lucide-bot", others(choose)),
            page("Effort", "lucide-gauge", efforts.map { effort in
                row(effort.name, on: effort.id == now.effort) { choose(.effort(effort.id)) }
            }),
            page("Fast", "lucide-zap", speeds ?? []),
            page("Mode", "lucide-shield", modes.map { mode in
                row(mode.name, on: mode.id == now.permissionMode) { choose(.mode(mode.id)) }
            }),
        ].compactMap { $0 }
    }

    private func others(_ choose: @escaping (Choice) -> Void) -> [UIMenuElement] {
        let agents = otherAgents.map { agent in
            let note: String? = switch agent.standing {
            case .ready: nil
            case .startsNewChat: String(localized: "Starts a new chat")
            case .notSetUp: String(localized: "Not set up")
            }
            return row(agent.name, note, enabled: agent.standing != .notSetUp, stays: false) {
                choose(.agent(agent.id))
            }
        }
        guard agents.isEmpty || otherAgents.contains(where: { $0.standing == .notSetUp }) else { return agents }
        // Apple's menus have no line under a section, only a title over it. So it is a row that can't be chosen.
        let setUp = row(String(localized: "Set up agents in Zeros on your Mac."), enabled: false) {}
        return agents.isEmpty ? [setUp] : [section("agents", agents), section("set-up", [setUp])]
    }

    /// Two rows, since a row of Apple's menus can't have a button in it.
    private func tryAgain(_ choose: @escaping (Choice) -> Void) -> [UIMenuElement] {
        [row(String(localized: "Couldn’t load models"), enabled: false) {},
         row(String(localized: "Try again"), enabled: !isTryingAgain) { choose(.retry) }]
    }

    /// One step deeper; none without rows.
    private func page(_ title: String.LocalizationValue, _ icon: String, _ rows: [UIMenuElement]) -> UIMenu? {
        guard !rows.isEmpty else { return nil }
        return UIMenu(title: String(localized: title), image: UIImage(named: icon), identifier: .init(icon),
                      children: rows)
    }

    private func section(_ id: String, title: String = "", _ rows: [UIMenuElement]) -> UIMenu {
        UIMenu(title: title, identifier: .init(id), options: .displayInline, children: rows)
    }

    private func row(_ title: String, _ subtitle: String? = nil, on: Bool = false, enabled: Bool = true,
                     stays: Bool = true, _ choose: @escaping () -> Void) -> UIAction {
        var attributes: UIMenuElement.Attributes = stays ? .keepsMenuPresented : []
        if !enabled { attributes.insert(.disabled) }
        return UIAction(title: title, subtitle: subtitle, attributes: attributes, state: on ? .on : .off) { _ in
            choose()
        }
    }
}
