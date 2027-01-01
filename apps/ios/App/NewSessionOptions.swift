import SwiftUI
import UIKit
import ZerosCore

struct NewSessionOptions: View {
    let project: String?
    let branch: String
    let suffix: String?
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void

    var body: some View {
        if let project {
            word(project.repositoryName + (suffix.map { " · " + $0 } ?? ""))
                .foregroundStyle(ZerosColor.secondary)
                .accessibilityHidden(true)
                .overlay {
                    NewSessionMenu(project: project, branch: branch, models: models,
                                   pickProject: pickProject, pickBranch: pickBranch, choose: choose)
                }
        } else {
            Button(action: pickProject) { word(String(localized: "Choose project")).foregroundStyle(ZerosColor.ink) }
                .accessibilityLabel("Choose project").accessibilityIdentifier("repository-chip")
        }
    }

    private func word(_ value: String) -> some View {
        HStack(spacing: 11) {
            Image("lucide-sliders-horizontal").font(.system(size: 20))
                .rotationEffect(.degrees(90)).accessibilityHidden(true)
            Text(verbatim: value).font(.body).lineLimit(1).minimumScaleFactor(0.5)
        }
        .padding(.horizontal, 4).frame(minHeight: 44).contentShape(.rect)
    }
}

struct NewSessionMenu: UIViewRepresentable {
    let project: String
    let branch: String
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void

    // Only the rows and checkmarks shown here. Chat mode and loading state have no row.
    private struct Content: Equatable {
        let project: String
        let branch: String
        let agent: String?
        let name: String?
        let models: [ComposerAgentMenu.Item]?
        let selected: String?
        let others: [ComposerAgentMenu.OtherAgent]?
        let efforts: [ComposerAgentMenu.Item]?
        let effort: String?
        let fast: Bool?
    }

    private var content: Content {
        Content(project: project, branch: branch, agent: models?.agentName, name: models?.name,
                models: models?.models, selected: models?.now.model, others: models?.otherAgents,
                efforts: models?.efforts, effort: models?.now.effort, fast: models?.fast)
    }

    @MainActor final class Shown {
        private(set) var latest: NewSessionMenu
        private var displayed: Content?
        private(set) var pending: Task<Void, Never>?

        init(_ menu: NewSessionMenu) { latest = menu }

        func update(_ menu: NewSessionMenu, on button: StayingMenuButton) {
            latest = menu
            guard pending == nil, displayed != menu.content else { return }
            // UIKit can trigger another SwiftUI update while presenting the menu.
            // Leave that update first, then apply only the last choices of this turn.
            pending = Task { [weak self, weak button] in
                guard let self, let button else { return }
                pending = nil
                let content = latest.content
                guard displayed != content else { return }
                displayed = content
                latest.install(on: button, actions: self)
            }
        }
    }

    func makeCoordinator() -> Shown { Shown(self) }

    func makeUIView(context: Context) -> StayingMenuButton {
        let button = StayingMenuButton()
        button.showsMenuAsPrimaryAction = true
        button.preferredMenuElementOrder = .fixed
        button.accessibilityIdentifier = "session-options"
        return button
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: StayingMenuButton, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions()
    }

    func updateUIView(_ button: StayingMenuButton, context: Context) {
        context.coordinator.update(self, on: button)
    }

    private func install(on button: StayingMenuButton, actions: Shown) {
        let projectTitle = String(localized: "Project"), start = String(localized: "Start from")
        var rows: [UIMenuElement] = [
            UIAction(title: projectTitle, subtitle: project.repositoryName, image: UIImage(named: "lucide-folder"),
                     identifier: .init("session.project")) { _ in actions.latest.pickProject() },
            UIAction(title: start, subtitle: branch, image: UIImage(named: "lucide-git-branch"),
                     identifier: .init("session.branch")) { _ in actions.latest.pickBranch() },
        ]
        var spoken = [String(localized: "Session options"), projectTitle, project, start, branch]
        if let models {
            let effort = models.efforts.first { $0.id == models.now.effort }?.name
            let detail = [models.name, effort].compactMap { $0 }.joined(separator: ", ")
            rows.append(UIMenu(title: String(localized: "Model"), subtitle: detail, image: UIImage(named: "lucide-bot"),
                               identifier: .init("model"), children: modelRows(models, actions: actions)))
            spoken += [models.agentName, detail]
        }
        button.accessibilityLabel = spoken.joined(separator: ", ")
        button.show(UIMenu(identifier: .init("session"), children: rows))
    }

    private func modelRows(_ menu: ComposerAgentMenu, actions: Shown) -> [UIMenuElement] {
        let models = menu.models.map { model in
            UIAction(title: model.name, identifier: .init("session.model.\(model.id)"),
                     state: model.id == menu.now.model ? .on : .off) { _ in actions.latest.choose(.model(model.id)) }
        }
        var rows: [UIMenuElement] = [
            UIMenu(title: menu.agentName, identifier: .init("models"), options: .displayInline, children: models)
        ]
        if !menu.otherAgents.isEmpty {
            let agents = menu.otherAgents.map { agent in
                UIAction(title: agent.name, subtitle: agent.standing == .notSetUp ? String(localized: "Not set up") : nil,
                         identifier: .init("session.agent.\(agent.id)"),
                         attributes: agent.standing == .notSetUp ? .disabled : []) { _ in actions.latest.choose(.agent(agent.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Other agents"), image: UIImage(named: "lucide-bot"),
                               identifier: .init("agents"), children: agents))
        }
        if !menu.efforts.isEmpty {
            let efforts = menu.efforts.map { effort in
                UIAction(title: effort.name, identifier: .init("session.effort.\(effort.id)"),
                         attributes: .keepsMenuPresented,
                         state: effort.id == menu.now.effort ? .on : .off) { _ in actions.latest.choose(.effort(effort.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Effort"), image: UIImage(named: "lucide-gauge"),
                               identifier: .init("effort"), children: efforts))
        }
        if let fast = menu.fast {
            let speeds = [false, true].map { on in
                UIAction(title: on ? String(localized: "Fast") : String(localized: "Normal"),
                         identifier: .init("session.speed.\(on)"), attributes: .keepsMenuPresented,
                         state: fast == on ? .on : .off) { _ in actions.latest.choose(.fast(on)) }
            }
            rows.append(UIMenu(title: String(localized: "Fast"), image: UIImage(named: "lucide-zap"),
                               identifier: .init("speed"), children: speeds))
        }
        return rows
    }
}
