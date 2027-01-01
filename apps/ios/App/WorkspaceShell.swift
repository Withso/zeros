import SwiftUI
import ZerosCore

private enum Sheet: Hashable, Identifiable {
    case status(ChatCacheKey.Workspace)
    var id: Self { self }
}

extension OrganizationStores {
    func owningStart(for route: Route) -> Route? {
        let item: WorkspaceStart?
        switch route {
        case .workspace(let workspace): item = newWorkspace.starts.first { $0.receipt.workspace == workspace }
        case .chat(let chat): item = newWorkspace.starts.first { $0.destination == chat }
        default: return nil
        }
        return item.map { .starting(key, $0.id) }
    }
}

struct WorkspaceShell: View {
    let session: SessionStore
    let scope: OrganizationStores
    @State private var path: [Route] = []
    /// A link put the workspace in the place of a screen that was open.
    @State private var replaces = false
    @State private var writing: ChatCacheKey?
    @State private var place = HomePlace.home
    @State private var home = HomeState()
    @State private var sheet: Sheet?
    private enum Entry: Identifiable {
        case typing, speaking
        var id: Self { self }
    }
    @State private var entry: Entry?
    @Environment(\.scenePhase) private var scenePhase
    @State private var reads = WorkspaceReads()
    @State private var hasPath = false

    private func newWorkspace() {
        entry = .typing
    }

    private func openSession(_ target: SessionEntry?) {
        guard session.scope === scope, scope.organization() != nil else { return }
        scope.newWorkspace.openEntry(target, in: scope)
        sheet = nil
        if entry == nil && path.last != .createWorkspace(scope.key) { entry = .typing }
    }

    private func handleEntry() {
        guard let action = session.entries.take(in: session, scope: scope) else { return }
        if case .newSession(let target) = action {
            openSession(target)
            return
        }
        scope.newWorkspace.projects.leaveEntry()
        entry = nil
        sheet = nil
        writing = nil
        home.settingsOpen = false
        home.arranging = false
        if case .workspace(let key) = action {
            replaces = !path.isEmpty
            path = [.workspace(key)]
        } else {
            path = []
            place = .home
        }
    }

    private func dictateWorkspace() {
        entry = .speaking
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
                                  newWorkspace: newWorkspace, dictate: dictateWorkspace, startIn: { openSession($0) })
                }
            } label: { Text(HomePlace.home.title) }
            Tab(value: HomePlace.search) {
                stack(.search) { WorkspaceSearch(scope: scope, place: $place) }
            } label: { Text(HomePlace.search.title) }
        }
    }

    private func awaitingOwner(_ route: Route) -> Bool {
        switch route {
        case .workspace, .chat: !scope.newWorkspace.loadedDraft
        default: false
        }
    }

    private var visibleRoute: Route? {
        guard let route = path.last, !awaitingOwner(route) else { return nil }
        return scope.owningStart(for: route) ?? route
    }

    private var replacement: Route? {
        if let route = path.last, let owner = scope.owningStart(for: route) { return owner }
        guard case .starting(let owner, let id) = path.last, owner == scope.key else { return nil }
        if let next = scope.newWorkspace.restarted[id] { return .starting(owner, next) }
        if scope.newWorkspace.rejectedID == id { return .createWorkspace(owner) }
        guard let chat = scope.newWorkspace.finished[id]?.chat, scope.authorizes(.chat(chat)) else { return nil }
        return .chat(chat)
    }

    var body: some View {
        places
        #if DEBUG
        .overlay(alignment: .topTrailing) { OpeningControl(online: scope.chats.online) }
        .overlay(alignment: .top) {
            if let probe = StartUploadProbe.shared { StartUploadControls(probe: probe, scope: scope) }
            if let probe = (scope.recovery as? CreationReplies)?.probe ?? FixtureTransport.shareProbe, !probe.report.isEmpty {
                Text(verbatim: probe.report).font(.caption2).accessibilityIdentifier("new-session-transfer")
                    .allowsHitTesting(false)
            }
        }
        #endif
        .sheet(item: $sheet) { item in
            switch item {
            case .status(let key): if let row = scope.workspaces.document(key) { WorkspaceStatus(row: row) { sheet = nil } }
            }
        }
        .fullScreenCover(item: $entry) { start in
            NavigationStack {
                WorkspaceCreator(scope: scope, listening: start == .speaking) { next in
                    guard entry == start, scope.authorizes(next) else { return false }
                    entry = nil
                    path.append(next)
                    return true
                }
            }
        }
        .onChange(of: session.entries.delivery, initial: true) { handleEntry() }
        .onChange(of: scope.newWorkspace.returnToField) {
            guard path.last == .creating(scope.key), scope.organization() != nil else { return }
            path[path.count - 1] = .createWorkspace(scope.key)
        }
        .onChange(of: replacement, initial: true) { _, next in
            guard let next, replacement == next, !path.isEmpty else { return }
            if case .starting(_, let id) = path.last, let finish = scope.newWorkspace.finished[id], finish.focused {
                writing = finish.chat
            }
            var swap = Transaction()
            swap.disablesAnimations = true
            withTransaction(swap) { path[path.count - 1] = next }
        }
        .onChange(of: scenePhase == .active && hasPath && scope.newWorkspace.loadedDraft && scope.canStartWorkspace, initial: true) { _, active in
            scope.startsActive = active
            if active { scope.resumeStarts() }
        }
        .task(id: scope.shareOptions) { await scope.publishShareOptions() }
        .task(id: scenePhase == .active && hasPath && scope.newWorkspace.loadedDraft && scope.canReceiveShares && scope.chats.online) {
            guard scenePhase == .active, hasPath, scope.newWorkspace.loadedDraft, scope.canReceiveShares,
                  scope.chats.online else { return }
            await scope.watchSharedStarts()
        }
        .onChange(of: scope.chats.online) { scope.resumeStarts() }
        .onChange(of: path) { routed(from: $0, to: $1) }
        // A shell made again starts with an empty path, which no change reports.
        .onAppear {
            guard !path.contains(.creating(scope.key)) else { return }
            scope.newWorkspace.pendingShown = false
            scope.newWorkspace.leftPending()
        }
        .onChange(of: scenePhase) { _, phase in
            #if DEBUG
            if FixtureTransport.resumeFile {
                FixtureTransport.away.withLock { $0 = phase == .background }
                if phase == .background { FixtureTransport.uploadGate.continuation.finish() }
            }
            #endif
            if phase == .background {
                scope.workspaces.backgrounded()
                reads.hide()
            } else if phase == .active {
                scope.chats.nudge()
                Task { await scope.shared?.send() }
            }
        }
        #if DEBUG
        .task(id: scope.generation) {
            if scope.recovery is FixtureTransport, FixtureDock.stream || FixtureDock.question {
                let replies = OpeningReplies.shared
                await replies.wait(for: 1)
                guard !Task.isCancelled else { return }
                scope.apply(.live([FixtureTransport.writableID: ["chat-1": FixtureDock.question ? .waiting : .working]]), visibleChat: reads.visible)
                if FixtureDock.stream {
                    await replies.wait(for: 4)
                    guard !Task.isCancelled else { return }
                    scope.apply(.live([FixtureTransport.writableID: ["chat-1": .idle]]), visibleChat: reads.visible)
                }
                return
            }
            if FixtureTransport.dockFailure, let server = scope.recovery as? FixtureTransport {
                await OpeningReplies.shared.wait(for: 1)
                guard !Task.isCancelled else { return }
                await server.failDockTurn()
                scope.apply(.resynced, visibleChat: reads.visible)
            }
        }
        .task(id: scope.generation) {
            let events = (scope.recovery as? SessionSampleTransport)?.stopEvents.stream
                ?? (scope.recovery as? FixtureTransport)?.chatEvents.stream
            guard let events else { return }
            for await effect in events { scope.apply(effect, visibleChat: reads.visible) }
        }
        #endif
        .task(id: scope.generation) {
            await scope.chats.restoreDrafts()
            await scope.chats.resumeSaved()
            await scope.shared?.send()
            #if DEBUG
            if FixtureTrouble.chosen == .reconnecting || FixtureDock.working && scope.recovery is FixtureTransport {
                scope.chats.setLive([FixtureTransport.writableID: ["chat-1": .working]], workspaceID: { $0 })
            }
            if FixtureTransport.openingNews {
                scope.chats.setLive([FixtureTransport.writableID: ["chat-7": .waiting]], workspaceID: { $0 })
            }
            if FixtureTransport.lists {
                // Two agents at work and one asking you something, as the account stream would say.
                var working = Dictionary(uniqueKeysWithValues: FixtureTransport.listWorkingIDs.map {
                    ($0, ["chat": AccountStreamLiveState.working])
                })
                working[FixtureTransport.listWaitingID] = ["chat": .waiting]
                scope.apply(.live(working), visibleChat: nil)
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
                hasPath = true
                return
            }
            // The phone's own network would bring an offline sample back at once.
            if SessionSample.chosen?.online == false { return }
            #endif
            for await online in paths() {
                let back = online && !scope.chats.online
                scope.chats.connectivity(online: online)
                hasPath = true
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
        .task(id: scenePhase == .active ? VisibleRead(route: visibleRoute, filter: path.isEmpty ? scope.workspaces.readFilter : nil) : nil) {
            guard scenePhase == .active else { return }
            guard path.isEmpty || visibleRoute != nil else { return }
            await reads.open(visibleRoute, in: scope, live: session.native != nil, stream: session.native?.stream)
        }
    }
}

#if DEBUG
extension WorkspaceShell {
    /// Opens the sample's chat over its workspace, as after two taps.
    fileprivate func open(_ sample: SessionSample) async {
        let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        let chat = ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)
        // Prepare the sample before navigating. The workspace route would also choose a chat.
        await scope.workspaces.openWorkspace(workspace)
        guard !Task.isCancelled, scope.authorizes(.chat(chat)) else { return }
        for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
        if !sample.draft.isEmpty { scope.chats.store(for: chat)?.composer.adopt(sample.draft) }
        if sample.focusesDraft { writing = chat }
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
        if awaitingOwner(route) && scope.newWorkspace.storageProblem {
            Button("Couldn’t save draft. Try again") { scope.newWorkspace.retrySaving() }.frame(minHeight: 44)
        } else if !awaitingOwner(route), scope.authorizes(route) {
            switch scope.owningStart(for: route) ?? route {
            case .createWorkspace:
                WorkspaceCreator(scope: scope) { next in
                    // Only from the screen that asked: leaving it meanwhile keeps you where you went.
                    guard path.last == .createWorkspace(scope.key), scope.authorizes(next) else { return false }
                    path[path.count - 1] = next
                    return true
                }
            case .starting(_, let id):
                if let item = scope.newWorkspace.starts.first(where: { $0.id == id }) {
                    StartingSession(item: item, scope: scope) { next in
                        guard path.last == route else { return }
                        path[path.count - 1] = .starting(scope.key, next.id)
                    }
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
            case .workspace(let key):
                SessionOpener(scope: scope, key: key, waits: replaces) { chat, focused in
                    guard path.last == .workspace(key), scope.authorizes(.chat(chat)) else { return }
                    writing = focused ? chat : nil
                    // The chat takes this screen's place where it stands, as one screen.
                    var swap = Transaction()
                    swap.disablesAnimations = true
                    withTransaction(swap) { path[path.count - 1] = .chat(chat) }
                }
            case .chat(let key):
                if let store = scope.chats.store(for: key) {
                    let showStatus = { sheet = .status(key.workspace) }
                    let select = { (next: ChatCacheKey) in
                        guard path.last == .chat(key), scope.authorizes(.chat(next)) else { return }
                        path[path.count - 1] = .chat(next)
                    }
                    SessionScreen(store: store, scope: scope, showStatus: showStatus, select: select, focused: writing == key)
                        // Inside the identity: another chat chosen in the title's menu appears too.
                        .onAppear { writing = nil; scope.chats.shown(key) }
                        .id(key)
                }
            }
        } else if awaitingOwner(route) {
            Color.clear
        } else if case .chat = route {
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
        if new.isEmpty { replaces = false }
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

    private func paths() -> AsyncStream<Bool> {
        #if DEBUG
        if FixtureTransport.openingReconnect {
            FixtureTransport.openingPath.continuation.yield(false)
            return FixtureTransport.openingPath.stream
        }
        #endif
        return networkPathUpdates()
    }

    private var streamTargets: [AccountStreamTarget] {
        let open: ChatCacheKey.Workspace?
        switch visibleRoute {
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
        case .createWorkspace, .creating, .starting: break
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
