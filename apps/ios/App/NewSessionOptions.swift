import SwiftUI
import UIKit
import ZerosCore

struct NewSessionOptions: View {
    let projects: NewSessionProjects
    let store: WorkspaceStore
    let project: String?
    let branch: String
    let suffix: String?
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void

    var body: some View {
        if projects.rows?.isEmpty == true {
            word(String(localized: "No project")).foregroundStyle(ZerosColor.secondary)
        } else if project == nil && (projects.legacy != nil || projects.failed) {
            Button(action: pickProject) { word(String(localized: "Choose project")).foregroundStyle(ZerosColor.ink) }
                .accessibilityLabel("Choose project").accessibilityIdentifier("repository-chip")
        } else {
            // Keep the same button when a cold menu gains its first choices.
            let name = project.map { projects.legacy == nil ? $0 : $0.repositoryName }
            let label = name.map { $0 + (suffix.map { " · " + $0 } ?? "") }
            word(label ?? String(localized: "Choose project"))
                .foregroundStyle(project == nil ? ZerosColor.ink : ZerosColor.secondary)
                .accessibilityHidden(true)
                .overlay {
                    NewSessionMenu(projects: projects, recent: projects.cold ? nil : projects.recent(in: store),
                                   project: project, branch: branch, models: models,
                                   pickProject: pickProject, pickBranch: pickBranch, choose: choose)
                }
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

private struct NewSessionMenu: UIViewRepresentable {
    @Environment(RepositoryIcons.self) private var icons: RepositoryIcons?
    let projects: NewSessionProjects
    let recent: [CloudProject]?
    let project: String?
    let branch: String
    let models: ComposerAgentMenu?
    let pickProject: () -> Void
    let pickBranch: () -> Void
    let choose: (ComposerAgentMenu.Choice) -> Void

    func makeCoordinator() -> NewSessionProjectImages { NewSessionProjectImages() }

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
        let projectTitle = String(localized: "Project"), start = String(localized: "Start from")
        let menu = NewSessionProjectsMenu(projects: projects, recent: recent, all: pickProject,
                                          images: context.coordinator, icons: icons, scale: context.environment.displayScale)
        guard let project else {
            button.accessibilityIdentifier = "repository-chip"
            button.accessibilityLabel = String(localized: "Choose project")
            button.show(menu.make(title: projectTitle, root: true))
            return
        }
        button.accessibilityIdentifier = "session-options"
        let picker: UIMenuElement = projects.legacy == nil ? menu.make(title: projectTitle, root: false)
            : UIAction(title: projectTitle, subtitle: project.repositoryName, image: UIImage(named: "lucide-folder")) { _ in pickProject() }
        var rows: [UIMenuElement] = [
            picker,
            UIAction(title: start, subtitle: branch, image: UIImage(named: "lucide-git-branch")) { _ in pickBranch() },
        ]
        var spoken = [String(localized: "Session options"), projectTitle, project, start, branch]
        if let models {
            let effort = models.efforts.first { $0.id == models.now.effort }?.name
            let detail = [models.name, effort].compactMap { $0 }.joined(separator: ", ")
            rows.append(UIMenu(title: String(localized: "Model"), subtitle: detail, image: UIImage(named: "lucide-bot"),
                               identifier: .init("model"), children: modelRows(models)))
            spoken += [models.agentName, detail]
        }
        button.accessibilityLabel = spoken.joined(separator: ", ")
        button.show(UIMenu(identifier: .init("session"), children: rows))
    }

    private func modelRows(_ menu: ComposerAgentMenu) -> [UIMenuElement] {
        let models = menu.models.map { model in
            UIAction(title: model.name, state: model.id == menu.now.model ? .on : .off) { _ in choose(.model(model.id)) }
        }
        var rows: [UIMenuElement] = [
            UIMenu(title: menu.agentName, identifier: .init("models"), options: .displayInline, children: models)
        ]
        if !menu.otherAgents.isEmpty {
            let agents = menu.otherAgents.map { agent in
                UIAction(title: agent.name, subtitle: agent.standing == .notSetUp ? String(localized: "Not set up") : nil,
                         attributes: agent.standing == .notSetUp ? .disabled : []) { _ in choose(.agent(agent.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Other agents"), image: UIImage(named: "lucide-bot"),
                               identifier: .init("agents"), children: agents))
        }
        if !menu.efforts.isEmpty {
            let efforts = menu.efforts.map { effort in
                UIAction(title: effort.name, attributes: .keepsMenuPresented,
                         state: effort.id == menu.now.effort ? .on : .off) { _ in choose(.effort(effort.id)) }
            }
            rows.append(UIMenu(title: String(localized: "Effort"), image: UIImage(named: "lucide-gauge"),
                               identifier: .init("effort"), children: efforts))
        }
        if let fast = menu.fast {
            let speeds = [false, true].map { on in
                UIAction(title: on ? String(localized: "Fast") : String(localized: "Normal"),
                         attributes: .keepsMenuPresented, state: fast == on ? .on : .off) { _ in choose(.fast(on)) }
            }
            rows.append(UIMenu(title: String(localized: "Fast"), image: UIImage(named: "lucide-zap"),
                               identifier: .init("speed"), children: speeds))
        }
        return rows
    }
}
