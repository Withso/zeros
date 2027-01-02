import SwiftUI
import UIKit
import ZerosCore

struct NewSessionOptions: View {
    let projects: NewSessionProjects
    let store: WorkspaceStore
    let project: String?
    let branch: String
    let suffix: String?
    let missing: Bool
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if projects.rows?.isEmpty == true {
            word(String(localized: "No project")).foregroundStyle(ZerosColor.secondary)
        } else if project == nil && (projects.legacy != nil || projects.failed) {
            Button(action: pickProject) { word(String(localized: "Choose project")).foregroundStyle(ZerosColor.ink) }
                .accessibilityLabel("Choose project").accessibilityIdentifier("repository-chip")
        } else {
            // Keep the same button when a cold menu gains its first choices.
            let name = project.map { projects.legacy == nil ? $0 : $0.repositoryName }
            word(name ?? String(localized: "Choose project"), detail: name == nil ? nil : suffix)
                .foregroundStyle(project == nil ? ZerosColor.ink : ZerosColor.secondary)
                // One element, whose two words nobody finds apart. The menu over it says them.
                .accessibilityElement(children: .ignore)
                .accessibilityHidden(true)
                .overlay {
                    NewSessionMenu(projects: projects, recent: projects.cold ? nil : projects.recent(in: store),
                                   project: project, branch: branch, models: models,
                                   pickProject: pickProject, pickBranch: pickBranch, choose: choose)
                }
        }
    }

    private func word(_ value: String, detail: String? = nil) -> some View {
        let detail = detail.map { detail in
            var last = AttributedString(detail)
            if missing { last.foregroundColor = ZerosColor.deletionText }
            return AttributedString(" · ") + last
        }
        return HStack(spacing: 11) {
            Image("lucide-sliders-horizontal").font(.system(size: 20))
                .rotationEffect(.degrees(90)).accessibilityHidden(true)
            if typeSize.isAccessibilitySize {
                Text(AttributedString(value) + (detail ?? "")).lineLimit(1).minimumScaleFactor(0.5)
            } else {
                // A long name ends in dots at its full size, and leaves the branch its half of the line.
                HStack(spacing: 0) {
                    Text(verbatim: value)
                    if let detail { Text(detail) }
                }
                .lineLimit(1)
            }
        }
        .font(.body)
        .padding(.horizontal, 4).frame(minHeight: 44).contentShape(.rect)
    }
}

struct NewSessionMenu: UIViewRepresentable {
    @Environment(RepositoryIcons.self) private var icons: RepositoryIcons?
    let projects: NewSessionProjects
    let recent: [CloudProject]?
    let project: String?
    let branch: String
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void

    // Include only visible choices. The root project picker hides branch and model settings.
    private struct Content: Equatable {
        let owner: ObjectIdentifier
        let picker: NewSessionProjectsMenu?
        let project: String?
        let branch: String?
        let agent: String?
        let name: String?
        let models: [ComposerAgentMenu.Item]?
        let selected: String?
        let others: [ComposerAgentMenu.OtherAgent]?
        let efforts: [ComposerAgentMenu.Item]?
        let effort: String?
        let fast: Bool?
    }

    private func content(icons: RepositoryIcons?, scale: CGFloat) -> Content {
        let visible = project == nil ? nil : models
        let picker = project != nil && projects.legacy != nil ? nil
            : NewSessionProjectsMenu(projects: projects, recent: recent, icons: icons, scale: scale)
        return Content(owner: ObjectIdentifier(projects), picker: picker, project: project,
                       branch: project == nil ? nil : branch, agent: visible?.agentName, name: visible?.name,
                       models: visible?.models, selected: visible?.now.model, others: visible?.otherAgents,
                       efforts: visible?.efforts, effort: visible?.efforts.isEmpty == false ? visible?.now.effort : nil,
                       fast: visible?.fast)
    }

    // An open menu can outlive the organization that supplied its actions.
    @MainActor struct Actions {
        weak var shown: Shown?
        weak var owner: NewSessionProjects?

        var latest: NewSessionMenu? {
            guard let menu = shown?.latest, menu.projects === owner else { return nil }
            return menu
        }
    }

    @MainActor final class Shown {
        let images = NewSessionProjectImages()
        private(set) var latest: NewSessionMenu?
        private var next: Content?
        private var displayed: Content?
        private(set) var pending: Task<Void, Never>?
        private var icons: RepositoryIcons?

        init(_ menu: NewSessionMenu) { latest = menu }

        func update(_ menu: NewSessionMenu, on button: StayingMenuButton,
                    icons: RepositoryIcons? = nil, scale: CGFloat = 1) {
            latest = menu
            self.icons = icons
            // Read access and artwork during SwiftUI observation, even when a task is pending.
            let content = menu.content(icons: icons, scale: scale)
            next = content
            guard pending == nil, displayed != content else { return }
            // UIKit can trigger another SwiftUI update while presenting the menu.
            // Leave that update first, then apply only the last choices of this turn.
            pending = Task { [weak self, weak button] in
                guard let self else { return }
                pending = nil
                guard let button, let latest, let next, displayed != next else { return }
                displayed = next
                latest.install(on: button, picker: next.picker, images: images, icons: self.icons,
                               actions: Actions(shown: self, owner: latest.projects))
            }
        }

        func invalidate() {
            pending?.cancel()
            pending = nil
            latest = nil
            next = nil
            icons = nil
        }
    }

    func makeCoordinator() -> Shown { Shown(self) }

    static func dismantleUIView(_ uiView: StayingMenuButton, coordinator: Shown) {
        coordinator.invalidate()
    }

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
        context.coordinator.update(self, on: button, icons: icons, scale: context.environment.displayScale)
    }

    private func install(on button: StayingMenuButton, picker: NewSessionProjectsMenu?,
                         images: NewSessionProjectImages, icons: RepositoryIcons?, actions: Actions) {
        let projectTitle = String(localized: "Project"), start = String(localized: "Start from")
        let menu = picker?.make(title: projectTitle, subtitle: project, images: images, icons: icons, actions: actions)
        guard let project else {
            guard let menu else { return }
            button.accessibilityIdentifier = "repository-chip"
            button.accessibilityLabel = String(localized: "Choose project")
            button.show(menu)
            return
        }
        button.accessibilityIdentifier = "session-options"
        let projectRow = menu ?? destination(button, "project", projectTitle, project.repositoryName, "lucide-folder") {
            actions.latest?.pickProject()
        }
        var rows: [UIMenuElement] = [
            projectRow,
            destination(button, "start", start, branch, "lucide-git-branch") { actions.latest?.pickBranch() },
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

    private func destination(_ button: StayingMenuButton, _ id: String, _ title: String, _ detail: String,
                             _ image: String, _ open: @escaping @MainActor () -> Void) -> UIMenu {
        // The submenu opens a searchable sheet directly. No intervening menu item is needed.
        let sheet = UIDeferredMenuElement.uncached { [weak button] finish in
            button?.dismissMenu(then: open)
            finish([])
        }
        return UIMenu(title: title, subtitle: detail, image: UIImage(named: image),
                      identifier: .init(id), children: [sheet])
    }

    private func modelRows(_ menu: ComposerAgentMenu, actions: Actions) -> [UIMenuElement] {
        let models = menu.models.map { model in
            UIAction(title: model.name, identifier: .init("session.model.\(model.id)"),
                     state: model.id == menu.now.model ? .on : .off) { _ in actions.latest?.choose(.model(model.id)) }
        }
        var rows: [UIMenuElement] = [
            UIMenu(title: menu.agentName, identifier: .init("models"), options: .displayInline, children: models)
        ]
        if !menu.otherAgents.isEmpty {
            let agents = menu.otherAgents.map { agent in
                UIAction(title: agent.name, subtitle: agent.standing == .notSetUp ? String(localized: "Not set up") : nil,
                         identifier: .init("session.agent.\(agent.id)"),
                         attributes: agent.standing == .notSetUp ? .disabled : []) { _ in actions.latest?.choose(.agent(agent.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Other agents"), image: UIImage(named: "lucide-bot"),
                               identifier: .init("agents"), children: agents))
        }
        if !menu.efforts.isEmpty {
            let efforts = menu.efforts.map { effort in
                UIAction(title: effort.name, identifier: .init("session.effort.\(effort.id)"),
                         attributes: .keepsMenuPresented,
                         state: effort.id == menu.now.effort ? .on : .off) { _ in actions.latest?.choose(.effort(effort.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Effort"), image: UIImage(named: "lucide-gauge"),
                               identifier: .init("effort"), children: efforts))
        }
        if let fast = menu.fast {
            let speeds = [false, true].map { on in
                UIAction(title: on ? String(localized: "Fast") : String(localized: "Normal"),
                         identifier: .init("session.speed.\(on)"), attributes: .keepsMenuPresented,
                         state: fast == on ? .on : .off) { _ in actions.latest?.choose(.fast(on)) }
            }
            rows.append(UIMenu(title: String(localized: "Fast"), image: UIImage(named: "lucide-zap"),
                               identifier: .init("speed"), children: speeds))
        }
        return rows
    }
}
