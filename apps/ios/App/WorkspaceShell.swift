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

    private struct VisibleRead: Equatable {
        let active: Bool
        let route: Route?
        let filter: ListFilter?
    }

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
                            ChatShell(store: store)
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
        .task(id: VisibleRead(active: scenePhase == .active, route: path.last,
                              filter: path.isEmpty ? scope.workspaces.readFilter : nil)) {
            guard scenePhase == .active else { return }
            switch path.last {
            case nil: await scope.workspaces.load()
            case .workspace(let key): await scope.workspaces.openWorkspace(key)
            case .chat(let key):
                if scope.authorizes(.chat(key)) { await scope.chats.store(for: key)?.open() }
            case .newWorkspace: break
            }
        }
    }
}

private func sessionTitle(_ chat: CloudChatSummary) -> String {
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

private struct ChatShell: View {
    let store: ChatStore

    var body: some View {
        Group {
            if store.transcript.failed {
                Button("Couldn’t load chat. Try again") { Task { await store.open() } }
            } else if store.transcript.value != nil {
                ContentUnavailableView("Transcript preview isn’t available yet", systemImage: "text.bubble")
            } else {
                ProgressView("Loading chat")
            }
        }
        .navigationTitle(store.metadata.map(sessionTitle) ?? "")
    }
}
