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
    @State private var place = HomePlace.home
    @State private var home = HomeState()
    @State private var sheet: Sheet?
    @State private var creating = false
    /// The sheet opens listening, from a composer's mic.
    @State private var dictating = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var reads = WorkspaceReads()

    private func newWorkspace() {
        dictating = false
        creating = true
    }

    private func dictateWorkspace() {
        dictating = true
        creating = true
    }

    /// Only in a build for development, with a real account.
    private var requestCounts: (() -> Void)? {
        #if DEBUG
        if session.native != nil { return { home.requestCounts = true } }
        #endif
        return nil
    }

    /// Apple's tabs keep both places as you left them; each has its own bottom bar (`PlaceBar`).
    private var places: some View {
        TabView(selection: $place) {
            Tab(value: HomePlace.home) {
                stack(.home) {
                    WorkspaceHome(session: session, scope: scope, state: home, place: $place,
                                  newWorkspace: newWorkspace, dictate: dictateWorkspace)
                }
            } label: { Text(HomePlace.home.title) }
            Tab(value: HomePlace.search) {
                stack(.search) { WorkspaceSearch(scope: scope, place: $place) }
            } label: { Text(HomePlace.search.title) }
        }
    }

    var body: some View {
        places
        .sheet(item: $sheet) { item in
            switch item {
            case .status(let key): if let row = scope.workspaces.document(key) { WorkspaceStatus(row: row) { sheet = nil } }
            }
        }
        // As on the board: the composer rises over Home, and sending opens the new session underneath.
        .sheet(isPresented: $creating, onDismiss: { dictating = false }) {
            WorkspaceCreator(scope: scope, presentation: .sheet, listening: dictating) { next in
                guard creating, scope.authorizes(next) else { return false }
                creating = false
                path.append(next)
                return true
            }
            .presentationDragIndicator(.visible)
        }
        .onChange(of: link, initial: true) { _, destination in
            guard let destination, destination.organizationID == scope.key.organizationID else { return }
            sheet = nil
            path = [.workspace(scope.key.workspace(destination.workspaceID))]
            link = nil
        }
        .onChange(of: path) { routed(from: $0, to: $1) }
        // A shell made again starts with an empty path, which no change reports.
        .onAppear {
            guard !path.contains(.creating(scope.key)) else { return }
            scope.newWorkspace.pendingShown = false
            scope.newWorkspace.leftPending()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                scope.workspaces.backgrounded()
                reads.hide()
            } else if phase == .active {
                scope.chats.nudge()
                Task { await scope.shared?.send() }
            }
        }
        .task(id: scope.generation) {
            await scope.chats.restoreDrafts()
            await scope.chats.resumeSaved()
            await scope.shared?.send()
            #if DEBUG
            if FixtureTransport.lists {
                // Two agents at work and one asking you something, as the account stream would say.
                var working = Dictionary(uniqueKeysWithValues: FixtureTransport.listWorkingIDs.map {
                    ($0, ["chat": AccountStreamLiveState.working])
                })
                working[FixtureTransport.listWaitingID] = ["chat": .waiting]
                scope.apply(.live(working), visibleChat: nil)
            }
            if FixtureTransport.working {
                // The agent run's chat is at work, as the account stream would say once its workspace is read.
                Task {
                    for _ in 0..<100 where scope.workspaces.workspaceID(matching: FixtureTransport.workingWorkspaceID) == nil {
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                    scope.apply(.live([FixtureTransport.workingWorkspaceID: [FixtureTransport.workingChatID: .working]]),
                                visibleChat: nil)
                }
            }
            if let sample = SessionSample.chosen { await open(sample) }
            // Access to the workspace you can send in ends while the app is open, as on the Home board's No longer available.
            if ProcessInfo.processInfo.arguments.contains("-fixture-workspace-removed") {
                Task {
                    try? await Task.sleep(for: .seconds(4))
                    FixtureTransport.gone.withLock { $0 = true }
                    scope.apply(.removed(workspaceId: FixtureTransport.writableID), visibleChat: nil)
                }
            }
            // The live connection is lost and doesn't come back, as on the Home board's Reconnecting.
            if ProcessInfo.processInfo.arguments.contains("-fixture-reconnecting") { scope.chats.connection.stream(away: true) }
            if ProcessInfo.processInfo.arguments.contains("-fixture-offline") || OfflineLaunchTransport.enabled {
                scope.chats.connectivity(online: false)
                return
            }
            // The phone's own network would bring an offline sample back at once.
            if SessionSample.chosen?.online == false { return }
            #endif
            for await online in networkPathUpdates() {
                let back = online && !scope.chats.online
                scope.chats.connectivity(online: online)
                guard back else { continue }
                session.native?.stream?.networkReturned()
                Task {
                    await scope.icons.reconnected()
                    await scope.shared?.send()
                }
            }
        }
        .task(id: scenePhase == .active) { if scenePhase == .active { await scope.icons.refresh() } }
        .onChange(of: streamTargets, initial: true) { _, targets in
            guard let native = session.native else { return }
            scope.chats.provesLive = { [weak native] in native?.stream?.provesLive(of: $0) ?? false }
            native.streamEffects = { [weak scope, weak native, reads] effect in
                scope?.apply(effect, visibleChat: reads.visible)
                guard effect == .coverageChanged, let scope else { return }
                scope.chats.connection.stream(away: native?.stream?.isAway ?? false)
                reads.coverageChanged(native?.stream, in: scope)
            }
            scope.chats.connection.stream(away: native.stream?.isAway ?? false)
            native.stream?.follow(targets)
        }
        .task(id: scenePhase == .active ? VisibleRead(route: path.last, filter: path.isEmpty ? scope.workspaces.readFilter : nil) : nil) {
            guard scenePhase == .active else { return }
            await reads.open(path.last, in: scope, live: session.native != nil, stream: session.native?.stream)
        }
    }
}

#if DEBUG
extension WorkspaceShell {
    /// Opens the sample's chat over its workspace, as after two taps.
    fileprivate func open(_ sample: SessionSample) async {
        let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        let chat = ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)
        path = [.workspace(workspace)]
        for _ in 0..<100 where scope.workspaces.session(chat) == nil { try? await Task.sleep(for: .milliseconds(50)) }
        guard scope.authorizes(.chat(chat)) else { return }
        for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
        if !sample.draft.isEmpty { scope.chats.store(for: chat)?.draft = sample.draft }
        path = [.chat(chat)]
        for text in sample.queued {
            try? await scope.chats.store(for: chat)?.sender.send(text, options: SendOptions(continuing: scope.workspaces.session(chat)))
        }
        if sample.reconnecting { scope.chats.connection.stream(away: true) }
        if !sample.online {
            // Once the chat was read, as when the network goes while you look at it.
            try? await Task.sleep(for: .seconds(1))
            scope.chats.connectivity(online: false)
        }
    }
}
#endif

extension WorkspaceShell {
    /// One of the two places with what opens over it, also over its bar, so only the place you are in has a path.
    private func stack(_ here: HomePlace, @ViewBuilder _ root: () -> some View) -> some View {
        NavigationStack(path: Binding { place == here ? path : [] } set: { if place == here { path = $0 } }) {
            root()
                // The bar shows no title, as on the board; the name is for VoiceOver and the back button's menu.
                .navigationTitle(here.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(removing: .title)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        AccountMenu(session: session, current: scope.key.organizationID,
                                    settings: { home.settingsOpen = true }, requestCounts: requestCounts)
                    }
                }
                // Pushed, as on the Settings board: it opens with a back button, not as a sheet.
                .navigationDestination(isPresented: Binding { home.settingsOpen && place == here } set: { home.settingsOpen = $0 }) {
                    SettingsView(session: session)
                }
                .navigationDestination(for: Route.self) { route in
                    destination(route)
                }
        }
        .background { NoTabBar().accessibilityHidden(true) }
        .toolbarVisibility(.hidden, for: .tabBar)
    }

    @ViewBuilder private func destination(_ route: Route) -> some View {
        if scope.authorizes(route) {
            switch route {
            case .createWorkspace:
                WorkspaceCreator(scope: scope) { next in
                    // Only from the screen that asked: leaving it meanwhile keeps you where you went.
                    guard path.last == .createWorkspace(scope.key), scope.authorizes(next) else { return false }
                    path[path.count - 1] = next
                    return true
                }
            case .creating:
                PendingSession(scope: scope) { chat in
                    guard path.last == .creating(scope.key), scope.authorizes(.chat(chat)) else { return false }
                    // The session takes the waiting screen's place where it stands, as one screen.
                    var swap = Transaction()
                    swap.disablesAnimations = true
                    withTransaction(swap) { path[path.count - 1] = .chat(chat) }
                    return true
                }
            case .workspace(let key) where SessionDesign.isOn:
                SessionOpener(scope: scope, key: key) { chat in
                    guard path.last == .workspace(key), scope.authorizes(.chat(chat)) else { return }
                    // The chat takes this screen's place where it stands, as one screen.
                    var swap = Transaction()
                    swap.disablesAnimations = true
                    withTransaction(swap) { path[path.count - 1] = .chat(chat) }
                }
            case .workspace(let key):
                WorkspaceSessions(scope: scope, key: key, showStatus: { sheet = .status(key) },
                                  open: { path.append($0) })
            case .chat(let key):
                if let store = scope.chats.store(for: key) {
                    let showStatus = { sheet = .status(key.workspace) }
                    let select = { (next: ChatCacheKey) in
                        guard path.last == .chat(key), scope.authorizes(.chat(next)) else { return }
                        path[path.count - 1] = .chat(next)
                    }
                    if SessionDesign.isOn {
                        SessionScreen(store: store, scope: scope, showStatus: showStatus, select: select).id(key)
                            .onAppear { scope.chats.shown(key) }
                    } else {
                        TranscriptScreen(store: store, workspaces: scope.workspaces, showStatus: showStatus, select: select)
                            .id(key)
                    }
                }
            }
        } else if SessionDesign.isOn, case .chat = route {
            SessionGone(leave: leaveGone)
        } else {
            WorkspaceGone(leave: leaveGone)
        }
    }

    private func leaveGone() {
        place = .home
        path.removeAll()
    }

    private func routed(from old: [Route], to new: [Route]) {
        // Search's keyboard goes as a result opens: while it stands, iOS 27 brings it back with the screen, over the
        // search field.
        if old.isEmpty, !new.isEmpty {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        // The waiting session's screen is shown while its route is in the path: a camera or picker over it is not
        // leaving it. Gone, what never reached a session goes back to the New workspace composer.
        let waiting = Route.creating(scope.key)
        guard old.contains(waiting), !new.contains(waiting) else { return }
        scope.newWorkspace.pendingShown = false
        scope.newWorkspace.leftPending()
    }

    private var streamTargets: [AccountStreamTarget] {
        let open: ChatCacheKey.Workspace?
        switch path.last {
        case .workspace(let key): open = key
        case .chat(let key): open = key.workspace
        default: open = nil
        }
        return scope.workspaces.followTargets(open: open)
    }
}

private struct VisibleRead: Equatable {
    let route: Route?
    let filter: ListFilter?
}

@MainActor final class WorkspaceReads {
    private var last: VisibleRead?
    private weak var visibleChat: ChatStore?
    /// A short return whose skipped read waits on the account stream's next answer: proven, the answer's revisions
    /// caught the chat up; anything else, it reads once.
    private var awaiting: (route: Route, workspaceID: String)?
    var visible: ChatStore? { visibleChat }

    func hide() {
        visibleChat?.isVisible = false
        visibleChat = nil
        awaiting = nil
    }

    /// `live`: signed in, so the security stream announces Home's changes. `stream`: what the account stream proves
    /// about a workspace's history, the only reason a workspace or chat screen may skip its read.
    func open(_ route: Route?, in scope: OrganizationStores, live: Bool, stream: (any StreamCoverage)? = nil) async {
        let next = VisibleRead(route: route, filter: route == nil ? scope.workspaces.readFilter : nil)
        let resumed = scope.workspaces.resumed()
        switch route {
        case .workspace(let key): scope.workspaces.showing(key.workspaceID)
        case .chat(let key): scope.workspaces.showing(key.workspace.workspaceID)
        default: scope.workspaces.showing(nil)
        }
        var chat: ChatStore?
        if case .chat(let key) = route, scope.authorizes(.chat(key)) { chat = scope.chats.store(for: key) }
        if visibleChat !== chat { hide() }
        visibleChat = chat
        awaiting = nil
        let coverage = live && !resumed.long && last == next ? Self.coverage(of: route, stream) : .unproven
        guard !Task.isCancelled, coverage == .unproven else {
            // Within a minute nothing is reread; only a change the stream announced meanwhile is.
            if coverage == .pending, let route, let id = Self.workspaceID(of: route) { awaiting = (route, id) }
            await chat?.shown()
            return
        }
        chat?.isVisible = true
        if resumed.long, route != nil { await scope.workspaces.load() }
        await read(route, chat: chat, in: scope, refreshHome: resumed.long || !live)
        // Only a read that ran to its end counts: one cut short, as when the app went inactive meanwhile, may have
        // skipped part of the screen's reads, so the next visit reads again.
        if !Task.isCancelled { last = next }
    }

    /// The account stream's proof changed while a skipped read waited on it.
    func coverageChanged(_ stream: (any StreamCoverage)?, in scope: OrganizationStores) {
        guard let waiting = awaiting else { return }
        let coverage = stream?.coverage(of: waiting.workspaceID) ?? .unproven
        guard coverage != .pending else { return }
        awaiting = nil
        guard coverage == .unproven, scope.authorizes(waiting.route) else { return }
        let chat = visibleChat
        Task { await self.read(waiting.route, chat: chat, in: scope, refreshHome: false) }
    }

    private func read(_ route: Route?, chat: ChatStore?, in scope: OrganizationStores, refreshHome: Bool) async {
        switch route {
        case nil: await scope.workspaces.openHome(refresh: refreshHome)
        case .workspace(let key): await scope.workspaces.openWorkspace(key)
        case .chat: await chat?.open()
        case .createWorkspace, .creating: break
        }
    }

    /// Home follows the security stream; a workspace or chat needs the account stream's proof.
    private static func coverage(of route: Route?, _ stream: (any StreamCoverage)?) -> AccountStreamCoverage {
        guard let route, let id = Self.workspaceID(of: route) else { return .proven }
        return stream?.coverage(of: id) ?? .unproven
    }

    private static func workspaceID(of route: Route) -> String? {
        switch route {
        case .workspace(let key): key.workspaceID
        case .chat(let key): key.workspace.workspaceID
        default: nil
        }
    }
}

func sessionTitle(_ chat: CloudChatSummary) -> String {
    if case .string(let title) = chat.fields["title"], !title.isEmpty { return title }
    return String(localized: "Untitled session")
}

/// A workspace's state and its pull request, from its page and its chats.
private struct WorkspaceStatus: View {
    let row: CloudWorkspaceDocument
    let close: () -> Void

    var body: some View {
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
            .toolbar { Button("Done") { close() } }
        }
    }
}

private struct WorkspaceSessions: View {
    let scope: OrganizationStores
    let key: ChatCacheKey.Workspace
    let showStatus: () -> Void
    let open: (Route) -> Void

    var body: some View {
        let resource = scope.workspaces.sessions(in: key)
        List {
            if scope.workspaces.detail(key)?.value == nil {
                Group {
                    if scope.workspaces.detail(key)?.failed == true {
                        Button("Couldn’t load workspace. Try again") { Task { await scope.workspaces.openWorkspace(key) } }
                    } else {
                        ProgressView("Loading workspace")
                    }
                }
                .listRowBackground(ZerosColor.canvas)
            } else {
                if case .unavailableInThisVersion = scope.workspaces.detail(key)?.value {
                    Label("Not available in this version", systemImage: "lock")
                }
                Section {
                    ForEach(resource?.value?.chats ?? [], id: \.id) { chat in
                        let model: String? = if case .string(let model) = chat.fields["model"] { model } else { nil }
                        NavigationLink(value: Route.chat(ChatCacheKey(workspace: key, chatID: chat.id))) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(sessionTitle(chat)).foregroundStyle(ZerosColor.ink)
                                if let model {
                                    Text(model).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary)
                                        .accessibilityHidden(true)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        // The row is named by its title alone, as before the model line; the model is its value.
                        .accessibilityValue(Text(verbatim: model ?? ""))
                    }
                    .listRowBackground(ZerosColor.canvas)
                    Group {
                        if resource?.failed == true {
                            Button("Couldn’t load sessions. Try again") { Task { await scope.workspaces.loadSessions(in: key) } }
                        } else if resource?.value == nil {
                            ProgressView("Loading sessions")
                        } else if resource?.value?.chats.isEmpty == true {
                            Text("No sessions")
                        }
                    }
                    .listRowBackground(ZerosColor.canvas)
                }
                if case .available = scope.workspaces.detail(key)?.value {
                    Button("Workspace status", action: showStatus).foregroundStyle(ZerosColor.ink)
                        .listRowBackground(ZerosColor.canvas)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(ZerosColor.ink)
        .navigationTitle(scope.workspaces.document(key).map { $0.title ?? $0.name } ?? String(localized: "Workspace"))
        // Inline wherever it opens from: a link opens it straight over Home, whose bar is inline, and a large title
        // left from that push sat over the first row.
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if scope.workspaces.canStartSession(in: key) {
                Button {
                    if let chat = scope.workspaces.startSession(in: key) { open(.chat(chat)) }
                } label: {
                    Label { Text("New session") } icon: { Image("lucide-square-pen") }
                }
                .accessibilityIdentifier("new-session")
            }
        }
    }
}

/// Takes Apple's tab bar away before the first frame. `toolbarVisibility` does so only after it: at every start the bar
/// showed for a moment under the app's own, and the composer jumped down.
private struct NoTabBar: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {}

    final class Controller: UIViewController {
        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            tabBarController?.setTabBarHidden(true, animated: false)
        }
    }
}
