import SwiftUI
import UIKit
import ZerosCore

/// UIKit needs a concrete image. Keep at most one menu of Home tiles as the field updates.
@MainActor final class NewSessionProjectImages {
    private struct Tile {
        let icon: RepositoryIcons.Icon?
        let scale: CGFloat
        let image: UIImage
    }
    private var tiles: [String: Tile] = [:]

    func image(for repository: String, icons: RepositoryIcons?, scale: CGFloat) -> UIImage? {
        let icon = icons?.icon(of: repository)
        if let tile = tiles[repository], tile.icon == icon, tile.scale == scale { return tile.image }
        let logo = RepositoryLogo(repository: repository).environment(icons).environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: logo)
        renderer.scale = scale
        guard let image = renderer.uiImage?.withRenderingMode(.alwaysOriginal) else { return nil }
        if tiles.count == 8 { tiles.removeAll(keepingCapacity: true) }
        tiles[repository] = Tile(icon: icon, scale: scale, image: image)
        return image
    }
}

@MainActor struct NewSessionProjectsMenu: Equatable {
    private struct Row: Equatable {
        let id: String
        let name: String
        let subtitle: String?
        let selected: Bool
        let repository: String?
        let icon: RepositoryIcons.Icon?
    }

    private let rows: [Row]?
    private let scale: CGFloat

    init(projects: NewSessionProjects, recent: [CloudProject]?, icons: RepositoryIcons?, scale: CGFloat) {
        let selected = projects.selected?.id
        self.scale = recent?.isEmpty == false ? scale : 1
        rows = recent?.map { project in
            let repository = project.repositories.first?.repository
            return Row(id: project.id, name: project.name, subtitle: projects.access(project)?.message(for: project),
                       selected: project.id == selected, repository: repository, icon: repository.flatMap { icons?.icon(of: $0) })
        }
    }

    func make(title: String, subtitle: String?, images: NewSessionProjectImages, icons: RepositoryIcons?,
              actions: NewSessionMenu.Actions) -> UIMenu {
        var children: [UIMenuElement] = []
        if let rows {
            let items = rows.map { row in
                let image = row.repository.flatMap { images.image(for: $0, icons: icons, scale: scale) }
                return UIAction(title: row.name, subtitle: row.subtitle, image: image,
                                identifier: .init("session.project.\(row.id)"), state: row.selected ? .on : .off) { [id = row.id] _ in
                    guard let menu = actions.latest, let project = menu.recent?.first(where: { $0.id == id }) else { return }
                    menu.projects.choose(project)
                }
            }
            if !items.isEmpty {
                children.append(UIMenu(identifier: .init("recent"), options: .displayInline, children: items))
            }
            children.append(UIAction(title: String(localized: "All projects"), image: UIImage(systemName: "magnifyingglass"),
                                     identifier: .init("session.projects.all")) { _ in actions.latest?.pickProject() })
        } else {
            // StayingMenuButton replaces this row in the open menu when the directory answers.
            children.append(UIAction(title: String(localized: "Loading…"), identifier: .init("session.projects.loading"),
                                     attributes: .disabled) { _ in })
        }
        return UIMenu(title: title, subtitle: subtitle, image: UIImage(named: "lucide-folder"),
                      identifier: .init("projects"), children: children)
    }
}

struct NewSessionProjectsPicker: View {
    let scope: OrganizationStores
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    private var projects: NewSessionProjects { scope.newWorkspace.projects }

    var body: some View {
        SessionSheet(title: String(localized: "Projects"), detents: [.large]) {
            List {
                if projects.failed {
                    VStack(spacing: 16) {
                        Text("Couldn’t load projects.").foregroundStyle(ZerosColor.secondary)
                        Button("Try again") { Task { await projects.refresh(in: scope) } }
                            .buttonStyle(.glass).frame(minHeight: 44)
                    }
                    .frame(maxWidth: .infinity).padding(.top, 240)
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
                } else if let rows = projects.rows {
                    let matches = rows.filter { search.isEmpty || $0.name.localizedStandardContains(search) }
                        .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                    if matches.isEmpty {
                        let message: LocalizedStringKey = rows.isEmpty ? "No project yet. Add one in Zeros on your Mac." : "No project found."
                        Text(message)
                            .foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity).padding(.top, 90)
                            .listRowSeparator(.hidden).listRowBackground(Color.clear)
                    }
                    group(matches.filter { $0.level == "organization" })
                    let personal = matches.filter { $0.level == "personal" }
                    if !personal.isEmpty {
                        Text("Only you").boardFont(14).foregroundStyle(ZerosColor.quiet)
                            .accessibilityAddTraits(.isHeader).listRowSeparator(.hidden).listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 20, leading: 24, bottom: 4, trailing: 24))
                        group(personal)
                    }
                } else {
                    PuzzleGlyph(seed: "projects", working: true).frame(maxWidth: .infinity)
                        .accessibilityLabel("Loading projects").listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search projects")
        }
    }

    private func group(_ rows: [CloudProject]) -> some View {
        ForEach(rows) { project in
            let selected = projects.selected?.id == project.id
            Button {
                projects.choose(project)
                dismiss()
            } label: {
                HStack(spacing: 12) {
                    if let source = project.repositories.first { RepositoryLogo(repository: source.repository) }
                    VStack(alignment: .leading, spacing: 0) {
                        Text(verbatim: project.name)
                        if let access = projects.access(project) {
                            Text(verbatim: access.message(for: project)).font(.footnote).foregroundStyle(ZerosColor.deletionText)
                        }
                    }
                    Spacer()
                    PickerCheck(selected: selected)
                }
                .foregroundStyle(ZerosColor.ink).frame(minHeight: 50).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .listRowInsets(EdgeInsets(top: 0, leading: 24, bottom: 0, trailing: 24))
            .listRowSeparator(.hidden).listRowBackground(Color.clear)
        }
    }
}

struct NewSessionProjectsBranches: View {
    let project: CloudProject
    let projects: NewSessionProjects
    let store: WorkspaceStore
    @Environment(\.dynamicTypeSize) private var size
    @State private var repository: CloudProject.Repository?

    var body: some View {
        if project.repositories.count == 1, let only = project.repositories.first {
            branches(only)
        } else {
            let height = 96 + 50 * CGFloat(project.repositories.count)
            SessionSheet(title: String(localized: "Start from"),
                         detents: size.isAccessibilitySize ? [.large] : [.height(height), .large]) {
                List(project.repositories) { source in
                    let explicit = projects.branch(for: source.repository)
                    let inherited = source.defaultBranch ?? store.starts[project.startScope(source)]?.branches.value?.reportedDefault
                    Button { repository = source } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: source.repository.repositoryName).foregroundStyle(ZerosColor.ink)
                            Spacer()
                            Text(verbatim: explicit ?? inherited ?? String(localized: "Default branch"))
                                .foregroundStyle(explicit == nil || explicit == inherited ? ZerosColor.quiet : ZerosColor.ink)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(ZerosColor.quiet)
                                .accessibilityHidden(true)
                        }
                        .frame(minHeight: 50).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 0, leading: 24, bottom: 0, trailing: 24))
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 0) {
                            Text("Start from").font(.headline)
                            Text(verbatim: project.name).font(.footnote).foregroundStyle(ZerosColor.secondary)
                        }
                    }
                }
            }
            .sheet(item: $repository) { branches($0) }
        }
    }

    private func branches(_ source: CloudProject.Repository) -> some View {
        NewSessionStartPicker(store: store, repository: source.repository, projectID: project.id,
                              defaultBranch: source.defaultBranch, selected: projects.branch(for: source.repository),
                              repositoryID: source.repositoryId, current: projects.start(for: source, in: project),
                              allowPullRequests: project.repositories.count == 1) { next in
            projects.pickStart(next, in: project)
        }
    }
}
