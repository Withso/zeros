import SwiftUI
import ZerosCore

private enum Sheet: Hashable, Identifiable {
    case status(ChatCacheKey.Workspace)
    var id: Self { self }
}

struct WorkspaceShell: View {
    let session: SessionStore
    let scope: OrganizationStores
    @State private var path: [Route] = []
    @State private var sheet: Sheet?
    @Environment(\.scenePhase) private var scenePhase

    private struct VisibleRead: Equatable {
        let active: Bool
        let route: Route?
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    ForEach(scope.workspaces.documents, id: \.id) { row in
                        NavigationLink(row.title ?? row.name, value: Route.workspace(scope.key.workspace(row.id)))
                    }
                    if scope.workspaces.page?.value?.nextCursor != nil {
                        Button("Load more") { Task { await scope.workspaces.load(next: true) } }
                    }
                    if scope.workspaces.page?.failed == true {
                        Button("Couldn’t load workspaces. Try again") { Task { await scope.workspaces.load() } }
                    } else if scope.workspaces.page?.value == nil {
                        ProgressView("Loading workspaces")
                    } else if scope.workspaces.documents.isEmpty {
                        Text("No workspaces")
                    }
                } header: {
                    Text(AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "")?.displayName ?? "Zeros")
                        .foregroundStyle(Color(uiColor: .label))
                } footer: {
                    Text("Fixture data")
                        .foregroundStyle(Color(uiColor: .label))
                }
                NavigationLink("New Workspace", value: Route.newWorkspace(scope.key))
            }
            .navigationTitle("Workspaces")
            .toolbar {
                Menu {
                    ForEach(session.organizations, id: \.id) { org in
                        Button { session.select(org.id) } label: {
                            if org.id == scope.key.organizationID { Label(org.name, systemImage: "checkmark") }
                            else { Text(org.name) }
                        }
                    }
                } label: {
                    Label("Organization", systemImage: "building.2")
                }
                .accessibilityLabel("Organization")
            }
            .refreshable { await scope.workspaces.load() }
            .navigationDestination(for: Route.self) { route in
                if scope.authorizes(route) {
                    switch route {
                    case .newWorkspace:
                        ContentUnavailableView("Workspace creation isn’t available yet", systemImage: "plus.rectangle")
                            .navigationTitle("New Workspace")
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
        .task(id: VisibleRead(active: scenePhase == .active, route: path.last)) {
            guard scenePhase == .active else { return }
            switch path.last {
            case nil: await scope.workspaces.load()
            case .workspace(let key): await scope.workspaces.loadSessions(in: key)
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
            Button("Workspace status", action: showStatus)
        }
        .navigationTitle(scope.workspaces.document(key).map { $0.title ?? $0.name } ?? "")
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
