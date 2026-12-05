import SwiftUI
import ZerosCore

private enum Sheet: Hashable, Identifiable {
    case status(ChatCacheKey.Workspace)
    var id: Self { self }
}

struct WorkspaceShell: View {
    let session: SessionStore
    @Binding var link: WorkspaceLink?
    let scope: OrganizationStores
    @State private var path: [Route] = []
    @State private var sheet: Sheet?
    @Environment(\.scenePhase) private var scenePhase
    @State private var reads = WorkspaceReads()

    var body: some View {
        NavigationStack(path: $path) {
            WorkspaceHome(session: session, scope: scope)
            .navigationDestination(for: Route.self) { route in
                if scope.authorizes(route) {
                    switch route {
                    case .newWorkspace:
                        NewWorkspace(store: scope.workspaces)
                    case .workspace(let key):
                        WorkspaceSessions(scope: scope, key: key, showStatus: { sheet = .status(key) })
                    case .chat(let key):
                        if let store = scope.chats.store(for: key) {
                            TranscriptScreen(store: store, workspaces: scope.workspaces,
                                             showStatus: { sheet = .status(key.workspace) },
                                             select: { next in
                                guard path.last == .chat(key), scope.authorizes(.chat(next)) else { return }
                                path[path.count - 1] = .chat(next)
                            })
                            .id(key)
                        }
                    }
                } else {
                    ContentUnavailableView("Workspace unavailable", systemImage: "folder")
                }
            }
            .sheet(item: $sheet) { item in
                switch item {
                case .status(let key):
                    if let row = scope.workspaces.document(key) {
                        NavigationStack {
                            List {
                                LabeledContent("Workspace", value: row.title ?? row.name)
                                LabeledContent("Repository", value: row.repository)
                                    .accessibilityIdentifier("status-repository")
                                switch row.state {
                                case .known(let state): LabeledContent("State", value: state.rawValue.capitalized)
                                case .unknown(let raw): LabeledContent("State", value: raw)
                                }
                                if let github = row.github, let number = github.prNumber {
                                    LabeledContent("Pull request", value: "#\(number)")
                                    if let state = github.prState { LabeledContent("PR state", value: state) }
                                    if let raw = github.prUrl, let url = URL(string: raw),
                                       url.scheme == "https", url.host != nil {
                                        Link("View pull request", destination: url)
                                    }
                                }
                            }
                            .navigationTitle("Workspace status")
                            .toolbar { Button("Done") { sheet = nil } }
                        }
                    }
                }
            }
        }
        .onChange(of: link, initial: true) { _, destination in
            guard let destination, destination.organizationID == scope.key.organizationID else { return }
            sheet = nil
            path = [.workspace(scope.key.workspace(destination.workspaceID))]
            link = nil
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { scope.workspaces.backgrounded() }
        }
        .task(id: scenePhase == .active ? VisibleRead(route: path.last, filter: path.isEmpty ? scope.workspaces.readFilter : nil) : nil) {
            guard scenePhase == .active else { return }
            await reads.open(path.last, in: scope, live: session.native != nil)
        }
    }
}

private struct VisibleRead: Equatable {
    let route: Route?
    let filter: ListFilter?
}

@MainActor final class WorkspaceReads {
    private var last: VisibleRead?

    func open(_ route: Route?, in scope: OrganizationStores, live: Bool) async {
        let next = VisibleRead(route: route, filter: route == nil ? scope.workspaces.readFilter : nil)
        let refresh = scope.workspaces.resumedAfterLongBackground()
        guard !Task.isCancelled, !live || refresh || last != next else { return }
        last = next
        if refresh, route != nil { await scope.workspaces.load() }
        switch route {
        case nil: await scope.workspaces.openHome(refresh: refresh || !live)
        case .workspace(let key): await scope.workspaces.openWorkspace(key)
        case .chat(let key):
            if scope.authorizes(.chat(key)) { await scope.chats.store(for: key)?.open() }
        case .newWorkspace: break
        }
    }
}

func sessionTitle(_ chat: CloudChatSummary) -> String {
    if case .string(let title) = chat.fields["title"], !title.isEmpty { return title }
    return String(localized: "Untitled session")
}

private struct WorkspaceSessions: View {
    let scope: OrganizationStores
    let key: ChatCacheKey.Workspace
    let showStatus: () -> Void

    var body: some View {
        let resource = scope.workspaces.sessions(in: key)
        List {
            if scope.workspaces.detail(key)?.value == nil {
                if scope.workspaces.detail(key)?.failed == true {
                    Button("Couldn’t load workspace. Try again") { Task { await scope.workspaces.openWorkspace(key) } }
                } else {
                    ProgressView("Loading workspace")
                }
            } else {
                if case .unavailableInThisVersion = scope.workspaces.detail(key)?.value {
                    Label("Not available in this version", systemImage: "lock")
                }
                Section("Sessions") {
                    ForEach(resource?.value?.chats ?? [], id: \.id) { chat in
                        NavigationLink(sessionTitle(chat), value: Route.chat(ChatCacheKey(workspace: key, chatID: chat.id)))
                    }
                    if resource?.failed == true {
                        Button("Couldn’t load sessions. Try again") { Task { await scope.workspaces.loadSessions(in: key) } }
                    } else if resource?.value == nil {
                        ProgressView("Loading sessions")
                    } else if resource?.value?.chats.isEmpty == true {
                        Text("No sessions")
                    }
                }
                if case .available = scope.workspaces.detail(key)?.value {
                    Button("Workspace status", action: showStatus)
                }
            }
        }
        .navigationTitle(scope.workspaces.document(key).map { $0.title ?? $0.name } ?? String(localized: "Workspace"))
    }
}
