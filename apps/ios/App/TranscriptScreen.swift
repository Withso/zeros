import SwiftUI
import ZerosCore

struct TranscriptScreen: View {
    let store: ChatStore
    let workspaces: WorkspaceStore
    let showStatus: () -> Void
    let select: (ChatCacheKey) -> Void
    @State private var position: ScrollPosition
    @State private var placedTimeline = false
    @State private var atBottom: Bool
    /// The group you left at the top when the chat was last open, while the saved copy still has it.
    @State private var openedAt: String?
    /// A long chat's groups are scroll targets: from the start when it opens where you left it, else once you scroll it.
    @State private var targetsOn: Bool
    /// Where the chat is scrolled to and what is moving it there, kept outside the view's state so scrolling doesn't
    /// redraw it.
    @State private var track = ScrollTrack()
    /// The chat changed while you were scrolled up: the jump button says so, and your place stays where it is.
    @State private var unseen = false
    /// A pull to refresh holds the top of the timeline open; a programmatic scroll then fights it, so none runs.
    @State private var refreshing = false
    @State private var planFailed = false
    /// Asks already brought into view and announced here. A reconnect sends the same ones again; they stay quiet.
    /// The screen is rebuilt for each chat, so this starts empty for every chat.
    @State private var announced: Set<String> = []
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var expanded: Set<String> = []
    @State private var expandedRuns: Set<String> = []
    /// You have moved the chat yourself, so opening it no longer pulls it to the end.
    @State private var userScrolled = false
    /// The first read since the chat opened has finished: "Updating…" shows only while the saved copy is caught up.
    @State private var caughtUp = false
    /// The screen's own bottom inset: the home indicator's, or the keyboard's while it shows.
    @State private var safeBottom: CGFloat = 0
    @State private var dictating = false

    init(store: ChatStore, workspaces: WorkspaceStore, showStatus: @escaping () -> Void,
         select: @escaping (ChatCacheKey) -> Void) {
        self.store = store
        self.workspaces = workspaces
        self.showStatus = showStatus
        self.select = select
        // Opened again in the same launch: the saved copy holds the group you left at the top, so the chat starts
        // there instead of at its end, and the jump to the latest shows at once.
        let place = store.place.flatMap { place in
            store.transcript.value?.groups.contains { $0.id == place } == true ? place : nil
        }
        _position = State(initialValue: place.map { ScrollPosition(id: $0, anchor: .top) } ?? ScrollPosition(idType: String.self))
        _atBottom = State(initialValue: place == nil)
        _openedAt = State(initialValue: place)
        _targetsOn = State(initialValue: place != nil)
    }

    private var key: ChatCacheKey.Workspace { store.key.workspace }
    private var agentOptions: CloudAgentOptions? {
        if case .options(let options) = workspaces.agentOptions(key)?.value { return options }
        return nil
    }
    /// Only a session started here has no summary: chat routes are otherwise opened from a listed one.
    private var isNew: Bool { store.metadata == nil }
    private var title: String { store.metadata.map(sessionTitle) ?? String(localized: "New session") }

    /// Messages on their way, or sent and not yet read back, drawn as bubbles until the transcript has them.
    private var outgoing: [OutgoingMessage] {
        let rows = store.transcript.value?.read.snapshot?.rows.values
        let sender = store.sender
        return SendCardStatus.outgoing(sender.queue, held: sender.held, confirming: sender.confirming)
            .filter { item in !(rows?.contains { $0.msgId == item.id } ?? false) && !item.text.isEmpty }
    }

    private func bubble(_ message: OutgoingMessage) -> some View {
        VStack(alignment: .trailing, spacing: 6) {
            Text(verbatim: message.text).font(.body).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(ZerosColor.surface, in: .rect(cornerRadius: 20))
                .accessibilityIdentifier("outgoing-message")
            if message.sending {
                HStack(spacing: 5) {
                    ProgressView().controlSize(.mini)
                    Text("Sending…").font(.caption).foregroundStyle(ZerosColor.secondary)
                }
                .transition(.opacity)
            }
        }
        .padding(.leading, 58).frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.vertical, 6)
        .animation(.snappy, value: message.sending)
    }

    var body: some View {
        VStack(spacing: 0) {
            if case .unavailableInThisVersion = workspaces.detail(key)?.value {
                Label("Not available in this version", systemImage: "lock")
            }
            if let notice = chatNotice {
                ChatNotice(kind: notice) { await store.open() }
            } else if store.transcript.failed && store.transcript.value == nil {
                Button("Couldn’t load chat. Try again") { Task { await store.open(older: store.requestedOlder) } }
            }
            if isNew && store.created {
                // On the server already: its summary is unknown, not missing.
                if !outgoing.isEmpty {
                    VStack(spacing: 0) { ForEach(outgoing) { bubble($0) } }
                        .padding(.horizontal, 20).padding(.top, 12)
                        .frame(maxHeight: .infinity, alignment: .top)
                } else if workspaces.sessions(in: key)?.loading == true {
                    ProgressView("Loading chat").frame(maxHeight: .infinity)
                } else {
                    Button("Couldn’t load this session. Try again") { Task { await store.lookUpSummary() } }
                        .frame(minHeight: 44).frame(maxHeight: .infinity)
                }
            } else if isNew && store.transcript.value == nil {
                ContentUnavailableView("New session", systemImage: "square.and.pencil")
                    .frame(maxHeight: .infinity)
            } else if let page = store.transcript.value {
                if page.groups.isEmpty && page.read.nextRangeRequest == nil && outgoing.isEmpty {
                    ContentUnavailableView("No messages yet", systemImage: "text.bubble")
                } else {
                    timeline(page)
                }
            } else if !store.transcript.failed {
                ProgressView("Loading chat").frame(maxHeight: .infinity)
            }
            Spacer(minLength: 0)
            // While you dictate, the live words take its place, as on the Voice board: at the largest text sizes the
            // bar was squeezed under them and its text clipped (run 50534995437).
            if let pullRequest, !dictating { pullRequestBar(pullRequest).transition(.opacity) }
            // In the stack, not a safe-area inset over the timeline, so the timeline ends where the composer starts.
            ChatComposerArea(store: store, workspaces: workspaces, waitingOn: waitingOn, safeBottom: safeBottom,
                             dictating: $dictating)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .readsBottomInset(into: $safeBottom)
        .background(ZerosColor.canvas)
        // The system bar: back, the session title as a dropdown, and the workspace ⋯ menu, all in Liquid Glass.
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        // Listens for live questions and approvals while a turn runs or the chat ends in a question.
        .task(id: listening) {
            if let agent = listening { await store.asks.run(store.key, agentId: agent) }
        }
        .toolbar {
            ToolbarItem(placement: .principal) { switcher }
            if hasWorkspaceActions {
                ToolbarItem(placement: .topBarTrailing) { workspaceMenu }
            }
        }
    }

    /// One line above a chat that can't be brought up to date, or whose workspace sleeps, as on the Send board. A
    /// page of history that failed says so in its own place instead.
    private var chatNotice: ChatNotice.Kind? {
        guard store.transcript.value != nil else { return nil }
        if !store.sender.pathOnline { return .offline(store.readAt) }
        if store.transcript.failed && !store.requestedOlder { return .refreshFailed }
        // Only where you can send: an archived or view-only workspace sleeps too, but nothing you do here wakes it.
        if workspaces.document(key)?.state == .known(.stopped), workspaces.canStartSession(in: key) { return .asleep }
        return nil
    }

    /// Where this phone's Stops landed: each after the newest group with a row stored before it.
    private func stopMarks(_ page: TranscriptPage) -> [String: [Date]] {
        guard let stops = store.sender.queue.stops, !stops.isEmpty else { return [:] }
        var marks: [String: [Date]] = [:]
        for stop in stops {
            let stoppedAt = Int((stop.timeIntervalSince1970 * 1000).rounded(.down))
            guard let group = page.groups.last(where: { $0.entries.contains { ($0.createdAt ?? .max) <= stoppedAt } })
            else { continue }
            marks[group.id, default: []].append(stop)
        }
        return marks
    }

    private var hasWorkspaceActions: Bool {
        if workspaces.canStartSession(in: key) { return true }
        if case .available = workspaces.detail(key)?.value { return true }
        return false
    }

    private var sessions: [CloudChatSummary] { workspaces.sessions(in: key)?.value?.chats ?? [] }

    /// The session title opens a native menu of this workspace's sessions, as `toolbarTitleMenu` does,
    /// keeping the working mark beside the title while a message is on its way.
    private var switcher: some View {
        Menu {
            Picker("Sessions", selection: Binding(
                get: { store.key.chatID },
                set: { id in if id != store.key.chatID { select(.init(workspace: key, chatID: id)) } }
            )) {
                ForEach(sessions, id: \.id) { chat in
                    Text(sessionTitle(chat)).tag(chat.id)
                }
            }
            .pickerStyle(.inline)
            if let page = store.transcript.value, !page.groups.isEmpty, store.metadata != nil {
                Section {
                    Button {
                        copy(page.copyText)
                    } label: {
                        Label {
                            Text(page.read.nextRangeRequest == nil ? "Copy transcript" : "Copy loaded transcript")
                        } icon: { Image("lucide-copy") }
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                if store.sender.busy || !outgoing.isEmpty {
                    ActivityLead(subject: .session(id: store.key.chatID), working: true)
                }
                Text(title).font(.headline).foregroundStyle(ZerosColor.ink).lineLimit(1).truncationMode(.tail)
                Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.quiet)
                    .accessibilityHidden(true)
            }
            // A principal item isn't narrowed by the bar, so a long title would run under back and ⋯: keep it between them.
            .frame(maxWidth: 220, minHeight: 44).contentShape(.rect)
            // Bar items don't grow with text size; a long press shows the title large instead.
            .accessibilityShowsLargeContentViewer { Text(title) }
        }
        .menuOrder(.fixed)
        .accessibilityLabel(title)
        // "iOS coordinator, working": the Run stream beside the title is spoken as words.
        .accessibilityValue(store.sender.busy || !outgoing.isEmpty ? String(localized: "working") : "")
        .accessibilityHint("Switch sessions")
        .accessibilityIdentifier("session-switcher")
    }

    private var workspaceMenu: some View {
        Menu {
            if workspaces.canStartSession(in: key) {
                Button {
                    if let next = workspaces.startSession(in: key) { select(next) }
                } label: {
                    Label { Text("New session") } icon: { Image("lucide-square-pen") }
                }
            }
            if case .available = workspaces.detail(key)?.value {
                Button(action: showStatus) {
                    Label { Text("Workspace status") } icon: { Image("lucide-info") }
                }
            }
        } label: {
            Label { Text("Workspace menu") } icon: { Image("lucide-ellipsis") }
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Workspace menu")
    }

    /// A short chat lays out every row at once. A lazy stack only measures what it shows and estimates the rest, and in
    /// a chat about one screen tall, shrinking it during a pull to refresh (a sent message leaving the list) set its
    /// estimates and the scroll offset chasing each other, which froze the app. A long chat still needs the lazy stack.
    /// Each stack is itself the scroll target layout, so its groups' ids are what the chat scrolls to when it opens
    /// where you left it, and what it reads as you scroll. A long chat opening at its end has no targets until you
    /// scroll it: with them from the start, one opened at the largest text size showed none of its rows (runs
    /// 50399503420 and 50407326154).
    @ViewBuilder private func stack<Content: View>(lazy: Bool, @ViewBuilder _ content: () -> Content) -> some View {
        if lazy {
            LazyVStack(alignment: .leading, spacing: 14, content: content).scrollTargetLayout(isEnabled: targetsOn)
        } else {
            VStack(alignment: .leading, spacing: 14, content: content).scrollTargetLayout()
        }
    }

    /// What the chat is waiting on you for, which the composer's placeholder names as on the Chat board.
    private var waitingOn: ComposerWaitingOn? {
        if !store.asks.asks.isEmpty { return .reply }
        if store.transcript.value?.parkedPlan != nil { return .plan }
        return nil
    }

    private func timeline(_ page: TranscriptPage) -> some View {
        let marks = stopMarks(page)
        // A running turn's steps show one line at a time, as on the board's Working frame; they fold once it ends.
        let liveTurn = page.turnAtWork(busy: store.sender.busy, delivered: store.sender.queue.delivered?.id)
        return ScrollView {
            stack(lazy: page.groups.count > 40) {
                // The saved copy shows at once; this line says it is being brought up to date.
                if !caughtUp && store.transcript.loading && !store.requestedOlder && !refreshing {
                    HistoryLine(text: "Updating…", busy: true).accessibilityIdentifier("updating")
                }
                if page.read.nextRangeRequest != nil {
                    if !store.sender.pathOnline {
                        HistoryLine(text: "Connect to load earlier messages", image: "lucide-wifi-off")
                    } else if store.transcript.failed && store.requestedOlder {
                        HistoryLine(text: "Couldn’t load earlier", image: "lucide-circle-alert", tone: Color("yellow-text")) {
                            Task { await store.open(older: true) }
                        }
                        .accessibilityIdentifier("load-earlier-failed")
                    } else {
                        Button("Load earlier messages") {
                            Task { await store.open(older: true) }
                        }.frame(minHeight: 44).disabled(store.transcript.loading)
                    }
                } else {
                    SessionStart(summary: store.metadata, options: agentOptions)
                }
                // One view per group, so each group is one scroll target under its own id.
                ForEach(page.groups) { group in
                    VStack(alignment: .leading, spacing: 0) {
                        // Only a turn in Plan mode ends in a plan: the board marks where that turn's work starts.
                        if page.planModeStarts.contains(group.id) {
                            LineDivider(identifier: "plan-mode") { Text("Plan mode") }
                        }
                        if group.entries.count >= 3 && !liveTurn.contains(group.id) {
                            RunHeader(group: group, open: expandedRuns.contains(group.id)) {
                                if !expandedRuns.insert(group.id).inserted { expandedRuns.remove(group.id) }
                            }
                            if expandedRuns.contains(group.id) {
                                // The opened run's steps hang from a rail, as on the board.
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(group.entries) { entry in row(entry, page: page, live: false) }
                                }
                                .padding(.leading, 18)
                                .overlay(alignment: .leading) {
                                    Rectangle().fill(Color("border2")).frame(width: 1).padding(.leading, 5)
                                        .accessibilityHidden(true)
                                }
                            }
                        } else {
                            ForEach(group.entries) { entry in
                                row(entry, page: page, live: liveTurn.contains(group.id))
                            }
                        }
                        ForEach(marks[group.id] ?? [], id: \.self) { date in
                            LineDivider(identifier: "stopped-by-you") {
                                Text("Stopped by you · \(date, format: .dateTime.hour().minute())")
                            }
                        }
                    }
                }
                if let note = store.sender.stopNote { StopNoteLine(note: note) }
                ForEach(store.asks.asks) { ask in
                    VStack(alignment: .leading, spacing: 0) {
                        LiveAskCard(ask: ask, connection: store.asks).padding(.vertical, 6)
                        // An approval holds the turn until you answer: the board counts how long it has waited.
                        if case .approval = ask { WaitingRow(since: store.asks.firstSeen(ask.id)) }
                    }
                    .id("ask-" + ask.id)
                }
                ForEach(outgoing) { bubble($0).id("outgoing-" + $0.id) }
            }
        }
        .contentMargins(.horizontal, 20, for: .scrollContent)
        .contentMargins(.vertical, 12, for: .scrollContent)
        // A chat opened again starts where you left it: the end would otherwise win over the saved place, and with
        // the copy already laid out nothing else moves it (run 50380507047).
        .defaultScrollAnchor(openedAt == nil ? UnitPoint.bottom : nil, for: .initialOffset)
        .defaultScrollAnchor(.topLeading, for: .alignment)
        .scrollPosition($position, anchor: .top)
        // The place you leave is the first group still on screen. A screen being taken away can report none on
        // screen, which is no place: the last one shown stays.
        .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { visible in
            let shown = Set(visible)
            guard let first = page.groups.first(where: { shown.contains($0.id) }) else { return }
            track.topGroup = first.id
        }
        .onScrollGeometryChange(for: Bool?.self) { geometry in
            guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
            return geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom > geometry.containerSize.height
        } action: { _, needsScroll in
            guard !placedTimeline, let needsScroll, page.groups.last != nil else { return }
            // The place you left is in the saved copy already, so the chat opens there at once, while it updates.
            if let place = leftPlace(in: page) {
                placedTimeline = true
                if needsScroll { settle(at: place) }
                return
            }
            // The end waits for the read: a cached copy can be shorter than the screen, and placing it would leave
            // the full chat opened at its top.
            guard !store.transcript.loading else { return }
            placedTimeline = true
            if needsScroll { settleAtEnd() }
        }
        // The read settled after the first layout: open where you left it, else at the newest message.
        .onAppear {
            if !store.transcript.loading { caughtUp = true }
            if let place = openedAt, !placedTimeline {
                placedTimeline = true
                settle(at: place)
            }
        }
        .onChange(of: store.transcript.loading) { _, loading in
            if !loading { caughtUp = true }
            guard !loading, !placedTimeline, let latest = store.transcript.value, latest.groups.last != nil else { return }
            placedTimeline = true
            if let place = leftPlace(in: latest) { settle(at: place) } else { settleAtEnd() }
        }
        // Leaving keeps the place you last stopped at for the next time this chat opens; left at its end, it opens at
        // the newest. A chat you only looked at keeps the place it opened at. Left while still scrolling, it keeps
        // where the scroll had got to.
        .onDisappear {
            if track.scrolling { keepPlace() }
            if track.moved { store.place = track.place }
        }
        .onScrollPhaseChange { _, phase in
            if phase == .interacting {
                userScrolled = true
                track.toLatest = false
            }
            track.scrolling = phase != .idle
            // A scroll of yours, or one VoiceOver makes, reads where it takes the chat from now on. A jump to the latest
            // goes to the end, which is no place to keep.
            if phase != .idle, !track.toLatest, !targetsOn { targetsOn = true }
            // Read where you stop, not as the screen is taken away: by then it can report nothing on screen.
            if phase == .idle { keepPlace() }
        }
        .onScrollGeometryChange(for: TimelineEnd?.self) { geometry in
            // A screen being taken away can report no size, which says nothing about where the chat is.
            guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
            return TimelineEnd(near: geometry.visibleRect.maxY >= geometry.contentSize.height - 16,
                               height: geometry.containerSize.height)
        } action: { old, new in
            guard let new else { return }
            // When the composer grows (photos, the keyboard) the chat that was at its end stays at its end. A chat
            // opened again where you left it starts away from its end, even while its first layout begins there.
            if let old, new.height < old.height, old.near, atBottom, !new.near, !refreshing {
                position.scrollTo(edge: .bottom)
            } else {
                atBottom = new.near
            }
        }
        .onChange(of: page.groups.last?.entries.last?.id) { _, _ in
            if atBottom, !refreshing { position.scrollTo(edge: .bottom) }
        }
        // Any newer revision of the same chat is activity: a new row, and a row that changed in place too, such as a
        // tool finishing. Older pages and a refresh that finds nothing new keep the revision as it was.
        .onChange(of: ChatRevision(page.read)) { old, new in
            guard old.key == new.key, new.revision > old.revision, placedTimeline else { return }
            if !atBottom || refreshing { unseen = true }
        }
        .onChange(of: atBottom) { _, bottom in if bottom { unseen = false } }
        // A new text size reflows the whole chat: one that was at its end stays at its end, once the reflow is done too.
        .onChange(of: typeSize) {
            guard atBottom, !refreshing else { return }
            position.scrollTo(edge: .bottom)
            Task {
                try? await Task.sleep(for: .milliseconds(150))
                if !refreshing { position.scrollTo(edge: .bottom) }
            }
        }
        // A question or approval that just arrived comes into view, and VoiceOver says so; one settling doesn't.
        // A pull to refresh shows what is already there, so it does neither.
        .onChange(of: store.asks.asks.map(\.id)) { _, new in
            let fresh = new.filter { !announced.contains($0) }
            announced.formUnion(new)
            guard let id = fresh.last, !refreshing else { return }
            jumpToLatest()
            let words = id.hasPrefix("p:") ? String(localized: "The agent needs your approval.")
                                           : String(localized: "The agent has a question.")
            AccessibilityNotification.Announcement(words).post()
        }
        // Your own new message always brings the chat to its end; one leaving the list once delivered does not.
        .onChange(of: outgoing.count) { old, new in
            if new > old, !refreshing { jumpToLatest() }
        }
        .overlay(alignment: .bottom) {
            if !atBottom {
                Group {
                    if unseen {
                        Button { jumpToLatest() } label: {
                            Label {
                                Text("New activity")
                            } icon: {
                                Image("lucide-arrow-down").accessibilityHidden(true)
                            }
                            .font(.subheadline)
                            .foregroundStyle(ZerosColor.ink)
                            .frame(minHeight: 32)
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(.capsule)
                    } else {
                        Button { jumpToLatest() } label: {
                            Image("lucide-arrow-down").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                                .accessibilityHidden(true)
                                .frame(width: 32, height: 32)
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(.circle)
                        .accessibilityLabel("Latest messages")
                    }
                }
                .padding(.bottom, 8)
                .transition(.opacity)
            }
        }
        .scrollDismissesKeyboard(.immediately)
        .refreshable {
            refreshing = true
            defer { refreshing = false }
            await store.open()
            await store.sender.refreshDelivered()
        }
        .accessibilityIdentifier("transcript-timeline")
    }

    /// `live`: the row is in the turn at work now. A step an earlier, stopped turn left unsettled is not running.
    private func row(_ entry: TranscriptEntry, page: TranscriptPage, live: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            TranscriptRow(entry: entry, page: page, expanded: $expanded, copy: copy,
                          plan: page.parkedPlan == entry.id && canAnswer ? planActions : nil,
                          live: live, tail: entry.id == page.groups.last?.entries.last?.id)
                .padding(.vertical, entry.tool == nil ? 6 : 0)
            // The newest turn shows its footer once the agent is done with it.
            if let footer = page.footers[entry.id], !(footer.isLast && store.sender.busy) {
                // The finished turn ends with what it changed.
                if footer.isLast && !footer.changes.isEmpty { FinishedChanges(changes: footer.changes) }
                TurnFooterBar(footer: footer, copy: copy)
            }
        }
    }

    /// Notes where you are now as the place to open at next time: the first group on screen, or nil at the end.
    /// Called as a scroll stops, yours or a jump to the latest, which counts as the end even if it stopped short.
    private func keepPlace() {
        track.place = atBottom || track.toLatest ? nil : track.topGroup ?? position.viewID(type: String.self)
        track.toLatest = false
        track.moved = true
    }

    /// The group you left at the top of the screen, while this copy still has it.
    private func leftPlace(in page: TranscriptPage) -> String? {
        guard let place = store.place, page.groups.contains(where: { $0.id == place }) else { return nil }
        return place
    }

    /// Opens the chat at the group you left at the top, repeated while rows settle as at the end.
    private func settle(at place: String) {
        // Scrolling to a group by its id needs the groups as targets. Turned on only now, a later try finds them.
        if !targetsOn { targetsOn = true }
        position.scrollTo(id: place, anchor: .top)
        track.settling?.cancel()
        track.settling = Task {
            for _ in 0..<3 {
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled, !userScrolled else { return }
                position.scrollTo(id: place, anchor: .top)
            }
        }
    }

    /// Opens the chat at its end. Rows lay out lazily with estimated heights, so the first jump can stop short; it is
    /// repeated while rows settle, unless you have started scrolling or asked for the latest meanwhile.
    private func settleAtEnd() {
        position.scrollTo(edge: .bottom)
        track.settling?.cancel()
        track.settling = Task {
            for _ in 0..<3 {
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled, !userScrolled else { return }
                position.scrollTo(edge: .bottom)
            }
        }
    }

    /// Brings the chat to its newest message, because you asked or something there needs you. A jump still bringing
    /// the chat to where it opened would pull it back: it stops.
    private func jumpToLatest() {
        track.settling?.cancel()
        // The end is the place to keep from now, whether or not the jump reports its scroll stopping.
        track.place = nil
        track.moved = true
        track.toLatest = true
        withAnimation(.snappy) { position.scrollTo(edge: .bottom) }
    }

    private nonisolated struct ChatRevision: Equatable {
        let key: ChatCacheKey
        let revision: Int
        init(_ read: ChatCacheRead) {
            key = read.key
            revision = read.snapshot?.revision ?? 0
        }
    }

    private nonisolated struct TimelineEnd: Equatable {
        let near: Bool
        let height: CGFloat
    }

    /// The workspace's pull request, shown above the composer once the newest turn has finished.
    private var pullRequest: (number: Int, url: URL)? {
        guard !store.sender.busy, outgoing.isEmpty, let page = store.transcript.value,
              page.footers.values.contains(where: \.isLast),
              let github = workspaces.document(key)?.github, let number = github.prNumber,
              !["closed", "merged"].contains(github.prState?.lowercased() ?? ""),
              let raw = github.prUrl, let url = URL(string: raw), url.scheme == "https", url.host != nil
        else { return nil }
        return (number, url)
    }

    /// As on the Finished board: a glass capsule at the composer's edge, the open pull request's green glyph, and its
    /// number where the board's line counts would need the server to send them.
    private func pullRequestBar(_ pullRequest: (number: Int, url: URL)) -> some View {
        HStack {
            Link(destination: pullRequest.url) {
                HStack(spacing: 8) {
                    Image("lucide-git-pull-request").foregroundStyle(ZerosColor.additionText).accessibilityHidden(true)
                    Text("View PR").foregroundStyle(ZerosColor.ink)
                    Text(verbatim: "#\(pullRequest.number)").foregroundStyle(ZerosColor.secondary)
                }
                .font(.callout)
            }
            .buttonStyle(.glass)
            .controlSize(.large)
            .accessibilityIdentifier("view-pr")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 6)
    }

    /// The chat's agent while there may be something live to answer; nil when there is nothing to listen for.
    private var listening: String? {
        // Not in the background: going there closes the socket, and coming back opens it again, when the workspace
        // sends what it still waits on.
        guard scenePhase != .background, canAnswer, let agent = store.savedAgent else { return nil }
        let running = store.sender.live == .working || store.sender.live == .waiting
        return running || store.transcript.value?.asksQuestion == true ? agent : nil
    }

    /// Whether you can act in this workspace: the composer's own rule.
    private var canAnswer: Bool {
        guard let row = workspaces.document(key), row.archivedAt == nil else { return false }
        return row.access(for: key.account.accountID).allowsExecution
    }

    private var planActions: PlanActions {
        PlanActions(busy: !outgoing.isEmpty || store.sender.submitting, failed: planFailed) { id, decision in
            let text = decision == .approve ? String(localized: "Approved the plan") : String(localized: "Rejected the plan")
            planFailed = false
            Task {
                do { try await store.sender.send(text, options: .plan(id, decision)) }
                catch SendError.inProgress {}
                // Not saved, so not sent: say so, and the card's actions stay to try again.
                catch { planFailed = true }
            }
        }
    }

    private func copy(_ text: String) {
        guard store.metadata != nil else { return }
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
    }
}

private struct TranscriptRow: View {
    let entry: TranscriptEntry
    let page: TranscriptPage
    @Binding var expanded: Set<String>
    let copy: (String) -> Void
    /// Set on the one plan you can answer from here.
    var plan: PlanActions?
    var ancestors: Set<String> = []
    /// The chat's turn is running: a step not yet settled is running now.
    var live = false
    /// The newest row on the page: a thought there, in a live turn, is still being thought.
    var tail = false
    @State private var showingPrevious = false
    @State private var selecting = false
    /// The message's width, so its long-press card lays it out as wide as it reads here.
    @State private var width: CGFloat = 0

    @ViewBuilder var body: some View {
        switch entry.content {
        case let .user(text, attachments):
            VStack(alignment: .trailing, spacing: 6) {
                if !attachments.isEmpty { attachmentChips(attachments) }
                if !text.full.isEmpty {
                    VStack(alignment: .leading) { Text(verbatim: text.visible) }.font(.body).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(ZerosColor.surface, in: .rect(cornerRadius: 20))
                        // One stop, read as a sentence that says who wrote it, as on the Accessibility board. The
                        // words go on the bubble, a new element, not on the text: a text labelled longer than it
                        // shows fails the audit as clipped.
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Text("You said: \(text.visible)"))
                        .contentShape(.contextMenuPreview, .rect(cornerRadius: 20))
                        .contextMenu { messageMenu(text.full, formatted: false) }
                        .sheet(isPresented: $selecting) { SelectTextSheet(text: text.full) }
                    if text.truncated { truncation(text.full) }
                }
            }
            .padding(.leading, 58).frame(maxWidth: .infinity, alignment: .trailing)
        case let .assistant(text, blocks):
            TranscriptMarkdown(blocks: blocks, copy: copy).frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
                // A long press lifts the start of the message as a bounded card above the menu, as on the Chat
                // board, never the whole of a long answer.
                .contextMenu { messageMenu(text.full, formatted: true) } preview: {
                    MessagePreview(blocks: blocks, width: width)
                }
                .sheet(isPresented: $selecting) { SelectTextSheet(text: plainText(markdown: text.full)) }
            if text.truncated { truncation(text.full) }
        case .tool(let tool):
            disclosure(entry.id, expanded: $expanded) { ToolRow(face: tool.face, id: entry.id, live: live) }
                .accessibilityIdentifier("tool-" + entry.id)
            if expanded.contains(entry.id) {
                VStack(alignment: .leading, spacing: 8) {
                    // An edit opens to its diff and a command to its output, as on the board's "Steps opened".
                    if let diff = tool.diff, !tool.face.failed {
                        DiffBox(face: tool.face, diff: diff)
                    } else if let command = tool.command {
                        CommandBox(command: command, output: tool.output, face: tool.face)
                        if tool.output.truncated { truncation(tool.fullOutput, output: true) }
                    } else {
                        if tool.detail.truncated { truncation(tool.fullOutput, output: true) }
                        if !tool.detail.visible.isEmpty {
                            Text(verbatim: tool.detail.visible).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary)
                                .textSelection(.enabled).lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                                .stepBox(failed: tool.face.failed)
                        }
                    }
                    if let children = page.children[tool.callID] { nested(children) }
                }
                .padding(.bottom, 6)
            }
            if let older = page.predecessors[entry.id] {
                Button("+\(older.count) more") { showingPrevious.toggle() }
                    .font(.subheadline).foregroundStyle(ZerosColor.secondary).frame(minHeight: 44)
                if showingPrevious { nested(older) }
            }
        case .thinking(let text):
            if let text {
                disclosure(entry.id, expanded: $expanded) {
                    if live && tail && entry.duration == nil {
                        LiveThought(id: entry.id, text: text)
                    } else if let duration = entry.duration.flatMap(runDuration) {
                        ToolRow(face: ToolFace(icon: .thinking, label: String(localized: "Thought for \(duration)")),
                                spokenTitle: entry.duration.flatMap(spokenDuration).map { String(localized: "Thought for \($0)") })
                    } else {
                        ToolRow(face: ToolFace(icon: .thinking, label: String(localized: "Thinking"),
                                               target: ToolFace.oneLine(text.visible, limit: 80)))
                    }
                }
                if expanded.contains(entry.id) {
                    literal(text).font(.subheadline).foregroundStyle(ZerosColor.secondary).padding(.bottom, 6)
                }
            } else {
                ToolRow(face: ToolFace(icon: .thinking, label: String(localized: "Thinking (redacted)"))).frame(minHeight: 44)
            }
        case .system(let text): literal(text).font(.subheadline).foregroundStyle(ZerosColor.secondary)
        case .question(let text):
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image("lucide-circle-question-mark").foregroundStyle(Color("orange-text"))
                    Text("Question").font(.subheadline.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                }
                literal(text).foregroundStyle(ZerosColor.ink)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ZerosColor.surface, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color("orange-text").opacity(0.5)) }
        case let .notice(text, error):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(error ? "lucide-circle-alert" : "lucide-triangle-alert")
                    .foregroundStyle(error ? Color("red-text") : ZerosColor.secondary)
                    .accessibilityLabel(error ? "Error" : "Warning")
                VStack(alignment: .leading, spacing: 2) { literal(text) }
                    .font(.subheadline).foregroundStyle(error ? Color("red-text") : ZerosColor.secondary)
            }
        case let .mode(label, reason):
            if let reason {
                disclosure(entry.id, expanded: $expanded) {
                    ToolRow(face: ToolFace(icon: .mode, label: label))
                }
                if expanded.contains(entry.id) { literal(reason).font(.subheadline).foregroundStyle(ZerosColor.secondary) }
            } else {
                ToolRow(face: ToolFace(icon: .mode, label: label)).frame(minHeight: 44)
            }
        case .plan(let review):
            PlanCard(review: review, actions: plan, copy: copy)
        case .unsupported:
            Text("This message isn’t supported in this version").font(.subheadline).foregroundStyle(ZerosColor.secondary)
        case .hidden: EmptyView()
        }
    }

    /// Sent photos and files by name. History holds no bytes, so there is nothing to preview.
    private func attachmentChips(_ attachments: [TranscriptAttachment]) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
                Label(attachment.label, systemImage: attachment.isImage ? "photo" : "doc.text")
                    .font(.footnote).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.quaternary, in: .capsule)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("sent-attachments")
    }

    /// Selectable text. A message's own text is selected through its long-press menu instead, so a long press there
    /// opens the menu.
    @ViewBuilder private func literal(_ text: TranscriptText) -> some View {
        Text(verbatim: text.visible).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        if text.truncated { truncation(text.full) }
    }

    /// Long-press actions on a message, as drawn on the Chat board.
    @ViewBuilder private func messageMenu(_ source: String, formatted: Bool) -> some View {
        let plain = formatted ? plainText(markdown: source) : source
        Button { copy(plain) } label: { Label { Text("Copy") } icon: { Image("lucide-copy") } }
        if formatted {
            Button { copy(source) } label: { Label { Text("Copy as Markdown") } icon: { Image("lucide-file-text") } }
        }
        Button { selecting = true } label: {
            Label { Text("Select text") } icon: { Image("lucide-text-cursor") }
        }
        ShareLink(item: plain) { Label { Text("Share…") } icon: { Image("lucide-share") } }
    }

    private func truncation(_ full: String, output: Bool = false) -> some View {
        HStack {
            Text(output ? "Output truncated" : "Text truncated").font(.footnote).foregroundStyle(ZerosColor.secondary)
            Spacer()
            Button(output ? "Copy full output" : "Copy full text") { copy(full) }
                .font(.footnote.weight(.medium)).foregroundStyle(ZerosColor.ink).frame(minHeight: 44)
        }
    }

    private func nested(_ entries: [TranscriptEntry]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(entries) { child in
                if child.id != entry.id && !ancestors.contains(child.id) {
                    TranscriptRow(entry: child, page: page, expanded: $expanded, copy: copy,
                                  ancestors: ancestors.union([entry.id]), live: live)
                }
            }
        }
        .padding(.leading, 12)
    }
}

/// One tool row: icon, what it did, the target, then its result, on one line, as the Mac draws it. A step still
/// running in a live turn swaps its icon for the Run stream and counts its time, as on the Chat board. At the
/// accessibility text sizes the row breaks into label, target and result, top to bottom, as on the Accessibility
/// board, and VoiceOver reads it as one sentence: "Edited ActivityLead.swift, 6 added, 2 removed."
private struct ToolRow: View {
    let face: ToolFace
    /// The row's id, which seeds its Run stream.
    var id = ""
    /// The turn is running, so a step that hasn't settled is running now.
    var live = false
    /// What VoiceOver says for the label when the words on screen are short: "Thought for 8 seconds".
    var spokenTitle: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    private var running: Bool { live && face.running }

    var body: some View {
        if running, let startedAt = face.startedAt {
            // Redrawn each second, so the time and what VoiceOver reads keep up.
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let elapsed = Int((context.date.timeIntervalSince1970 * 1000).rounded(.down)) - startedAt
                // A phone clock a little behind the server's still counts from one second.
                row(result: runDuration(milliseconds: max(elapsed, 1000)), spokenResult: spokenDuration(milliseconds: max(elapsed, 1000)))
            }
        } else {
            row(result: face.result, spokenResult: spokenResult)
        }
    }

    @ViewBuilder private func row(result: String?, spokenResult: String?) -> some View {
        Group {
            if typeSize.isAccessibilitySize {
                HStack(alignment: .top, spacing: 8) {
                    icon
                    VStack(alignment: .leading, spacing: 4) {
                        label.fixedSize(horizontal: false, vertical: true)
                        if let target = face.target {
                            Text(verbatim: target)
                                .font(face.targetIsCode ? ZerosType.toolTarget : .subheadline)
                                .foregroundStyle(face.targetIsFile ? ZerosColor.ink : ZerosColor.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        trailing(result)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 6)
            } else {
                HStack(spacing: 8) {
                    icon
                    label.lineLimit(1)
                    if let target = face.target {
                        if face.targetIsFile {
                            FileTag(name: target)
                        } else {
                            Text(verbatim: target)
                                .font(face.targetIsCode ? ZerosType.toolTarget : .subheadline)
                                .foregroundStyle(ZerosColor.secondary).lineLimit(1).truncationMode(.tail)
                        }
                    }
                    Spacer(minLength: 4)
                    trailing(result)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: spoken(result: spokenResult)))
    }

    private var icon: some View {
        Group {
            if running {
                PuzzleGlyph(seed: id, working: true, style: .stream)
            } else {
                Image(face.icon.rawValue).font(.subheadline)
                    .foregroundStyle(face.failed ? Color("red-text") : ZerosColor.secondary)
            }
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }

    @ViewBuilder private func trailing(_ result: String?) -> some View {
        if let added = face.added, let removed = face.removed, !face.failed {
            DiffCounts(added: added, removed: removed)
        } else if let result {
            Text(verbatim: result).font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary).fixedSize()
        }
    }

    /// Settled steps read quietly, a running one in full ink with the board's shimmer, a failed one in red.
    @ViewBuilder private var label: some View {
        let text = Text(face.title).font(.subheadline)
        if face.failed {
            text.foregroundStyle(Color("red-text")).layoutPriority(1)
        } else if running {
            text.fontWeight(.medium).modifier(Shimmer()).layoutPriority(1)
        } else {
            text.foregroundStyle(ZerosColor.secondary).layoutPriority(1)
        }
    }

    /// The result in words: "48 seconds", "exit code 1", "6 added, 2 removed".
    private var spokenResult: String? {
        if let added = face.added, let removed = face.removed, !face.failed {
            return String(localized: "\(added) added, \(removed) removed")
        }
        if face.failed { return face.exitCode.flatMap { $0 == 0 ? nil : String(localized: "exit code \($0)") } }
        if face.trailing == nil, let startedAt = face.startedAt, let settledAt = face.settledAt, face.duration != nil {
            return spokenDuration(milliseconds: settledAt - startedAt)
        }
        return face.result
    }

    /// The row as one sentence, as on the Accessibility board: "Running: Run iOS unit tests, 48 seconds."
    private func spoken(result: String?) -> String {
        var title = spokenTitle ?? face.title
        if face.icon == .edit, face.label == String(localized: "Edit"), !face.failed, !running {
            title = String(localized: "Edited")
        }
        if running { title = String(localized: "Running: \(title)") }
        var sentence = title
        if let target = face.target { sentence += face.targetIsFile ? " " + target : ", " + target }
        if let result { sentence += ", " + result }
        return sentence
    }
}

/// "+6 −2" in the diff colours, read out as words.
private struct DiffCounts: View {
    let added: Int
    let removed: Int

    var body: some View {
        HStack(spacing: 4) {
            Text(verbatim: "+\(added)").foregroundStyle(ZerosColor.additionText)
            Text(verbatim: "−\(removed)").foregroundStyle(ZerosColor.deletionText)
        }
        .font(ZerosType.toolTarget).fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("\(added) lines added, \(removed) removed"))
    }
}

/// The Chat board's shimmer on a running step: quiet words with a light passing over them every 2.2 s. It moves only
/// when the Run stream beside it may (on screen, in the foreground, without Reduce Motion or Low Power); otherwise the
/// words stay still, in full ink.
private struct Shimmer: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var phase
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    private var moving: Bool {
        MotionGate.allows(visible: visible, surface: true, foreground: phase == .active, reduced: reduced, lowPower: lowPower)
    }

    func body(content: Content) -> some View {
        Group {
            if moving {
                TimelineView(.animation(minimumInterval: 1 / 30)) { context in
                    let cycle = 2.2
                    let progress = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: cycle) / cycle
                    // The light crosses from before the first letter to past the last.
                    let center = -0.3 + 1.6 * progress
                    content.foregroundStyle(LinearGradient(
                        stops: [.init(color: ZerosColor.secondary, location: 0.4), .init(color: ZerosColor.ink, location: 0.5),
                                .init(color: ZerosColor.secondary, location: 0.6)],
                        startPoint: UnitPoint(x: center - 1, y: 0.5), endPoint: UnitPoint(x: center + 1, y: 0.5)))
                }
            } else {
                content.foregroundStyle(ZerosColor.ink)
            }
        }
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
    }
}

/// A thought still being thought: the Run stream, then "Thinking · " and its opening words, as on the Chat board.
private struct LiveThought: View {
    let id: String
    let text: TranscriptText

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            PuzzleGlyph(seed: id, working: true, style: .stream)
                .frame(width: 20, height: 20)
                .accessibilityHidden(true)
            Text("\(Text("Thinking").foregroundStyle(ZerosColor.ink)) · \(ToolFace.oneLine(text.visible, limit: 160))")
                .font(.subheadline).foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        // The Run stream is spoken as "Working", never as a picture.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Working. Thinking: \(ToolFace.oneLine(text.visible, limit: 160))"))
    }
}

/// How long an approval has waited for you, under its card: "Waiting for you · 1m".
private struct WaitingRow: View {
    let since: Date

    var body: some View {
        HStack(spacing: 8) {
            Image("lucide-hourglass").font(.subheadline).foregroundStyle(Color("orange-text"))
                .frame(width: 20, height: 20).accessibilityHidden(true)
            Text("Waiting for you").font(.subheadline).foregroundStyle(ZerosColor.secondary)
            Spacer(minLength: 4)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(verbatim: Self.waited(context.date.timeIntervalSince(since)))
            }
            .font(ZerosType.toolTarget).foregroundStyle(ZerosColor.secondary).fixedSize()
        }
        .frame(minHeight: 32)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("waiting-for-you")
    }

    /// Seconds for the first minute, then whole minutes and hours, as the board's "1m".
    static func waited(_ interval: TimeInterval) -> String {
        let seconds = max(0, Int(interval))
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3600 { return "\(seconds / 60)m" }
        return "\(seconds / 3600)h"
    }
}

/// An opened edit, as on the board's "Steps opened": the file and its counts, then each changed line on its tint,
/// with the file's line numbers where the provider gave them.
private struct DiffBox: View {
    let face: ToolFace
    let diff: ToolDiff

    private var numbered: Bool { diff.lines.contains { $0.number != nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if let file = face.target, face.targetIsFile { FileTag(name: file) }
                Spacer(minLength: 4)
                if let added = face.added, let removed = face.removed { DiffCounts(added: added, removed: removed) }
            }
            .padding(.leading, 8).padding(.trailing, 12).padding(.vertical, 7)
            Rectangle().fill(Color("border2")).frame(height: 0.5)
            ScrollView(.horizontal) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(diff.lines.enumerated()), id: \.offset) { _, line in DiffLineRow(line: line, numbered: numbered) }
                }
                .padding(.vertical, 6)
            }
            .scrollIndicators(.hidden)
            if diff.more > 0 {
                Text("\(diff.more) more changed lines").font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
        .clipShape(.rect(cornerRadius: 12))
        .stepBox(failed: false)
        .accessibilityIdentifier("step-diff")
    }
}

private struct DiffLineRow: View {
    let line: ToolDiff.Line
    let numbered: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            if numbered {
                Text(verbatim: line.number.map(String.init) ?? "")
                    .foregroundStyle(ZerosColor.secondary)
                    .frame(minWidth: 30, alignment: .trailing).padding(.trailing, 8)
            }
            switch line.change {
            case .gap:
                Text(verbatim: "⋯").foregroundStyle(ZerosColor.secondary).padding(.leading, 12)
            case .context, .removed, .added:
                Text(verbatim: marker).foregroundStyle(markerColor).frame(width: 12, alignment: .leading)
                    .padding(.leading, numbered ? 0 : 12)
                Text(verbatim: line.text.isEmpty ? " " : line.text)
                    .foregroundStyle(line.change == .context ? ZerosColor.secondary : ZerosColor.ink)
                    .fixedSize()
                    .padding(.trailing, 12)
            }
        }
        .font(ZerosType.code)
        .padding(.vertical, 1)
        // The tint runs past the line to the box's edge; the box clips it.
        .background(alignment: .leading) { tint.frame(width: 4000) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(spoken))
    }

    private var marker: String {
        switch line.change {
        case .removed: "-"
        case .added: "+"
        case .context, .gap: ""
        }
    }

    private var markerColor: Color { line.change == .removed ? ZerosColor.deletionText : ZerosColor.additionText }

    private var tint: Color {
        switch line.change {
        case .removed: ZerosColor.deletionText.opacity(0.13)
        case .added: ZerosColor.additionText.opacity(0.13)
        case .context, .gap: .clear
        }
    }

    private var spoken: String {
        switch line.change {
        case .removed: String(localized: "Removed: \(line.text)")
        case .added: String(localized: "Added: \(line.text)")
        case .context: line.text
        case .gap: String(localized: "Lines not shown")
        }
    }
}

/// An opened command, as on the board's "Steps opened": the command as typed, what it printed, and how it ended. A
/// failed one shows what it printed, on a red edge.
private struct CommandBox: View {
    let command: TranscriptText
    let output: TranscriptText
    let face: ToolFace

    private var ending: String? {
        let parts = [face.exitCode.map { String(localized: "exit \($0)") }, face.duration].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 2) {
                // A failed step shows what it printed; with nothing printed, the command it ran.
                if !face.failed || output.visible.isEmpty {
                    Text("\(Text(verbatim: "$").foregroundStyle(ZerosColor.secondary)) \(command.visible)")
                }
                if !output.visible.isEmpty { Text(Self.marked(output.visible)) }
                if !face.failed, let ending { Text(verbatim: ending).foregroundStyle(ZerosColor.secondary) }
            }
            .font(ZerosType.code).foregroundStyle(ZerosColor.ink)
            .textSelection(.enabled)
            .fixedSize()
            .padding(.horizontal, 12).padding(.vertical, 10)
        }
        .scrollIndicators(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
        .stepBox(failed: face.failed)
        .accessibilityIdentifier("step-output")
    }

    /// The output with the board's marks: a line's leading "error" in red, a leading ✓ in green and ✗ in red.
    static func marked(_ text: String) -> AttributedString {
        var result = AttributedString()
        for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if index > 0 { result.append(AttributedString("\n")) }
            var piece = AttributedString(String(line))
            let word = line.prefix { !$0.isWhitespace }
            let color: Color? = switch word.trimmingCharacters(in: CharacterSet(charactersIn: ":")).lowercased() {
            case "error", "✗", "✘": ZerosColor.deletionText
            case "✓", "✔": ZerosColor.additionText
            default: nil
            }
            if let color, let range = piece.range(of: String(word)) { piece[range].foregroundColor = color }
            result.append(piece)
        }
        return result
    }
}

private extension View {
    /// The quiet box an opened step sits in, with a red edge when the step failed.
    func stepBox(failed: Bool) -> some View {
        background(Color("bg3"), in: .rect(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(failed ? Color("red-text").opacity(0.5) : Color("border2"), lineWidth: failed ? 1 : 0.5)
            }
    }
}

/// A file name as a tag: a small typed letter, then the name, on a quiet chip.
struct FileTag: View {
    let name: String

    var body: some View {
        let hue = Self.hue(name)
        HStack(spacing: 6) {
            Text(verbatim: Self.letter(name)).font(.system(size: 9, weight: .bold)).foregroundStyle(hue)
                .frame(width: 14, height: 14)
                .background(hue.opacity(0.133), in: .rect(cornerRadius: 4))
                .accessibilityHidden(true)
            Text(verbatim: name).boardFont(14).foregroundStyle(ZerosColor.ink).lineLimit(1).truncationMode(.middle)
        }
        .padding(.leading, 5).padding(.trailing, 8).frame(minHeight: 26)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 7))
        .overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(Color("border3")) }
    }

    /// The extension's first letter, as the Mac's file tags show it: S for Swift, T for TypeScript.
    static func letter(_ name: String) -> String {
        guard let ext = name.split(separator: ".").last, ext.count < name.count else { return "F" }
        return String(ext.prefix(1)).uppercased()
    }

    /// The letter's colour, by kind as the Mac's file icons colour them: Swift orange, JSON and JavaScript yellow,
    /// TypeScript, HTML and images blue, and so on; anything else grey.
    static func hue(_ name: String) -> Color {
        guard let ext = name.split(separator: ".").last.map({ $0.lowercased() }), ext.count < name.count else {
            return ZerosColor.secondary
        }
        switch ext {
        case "swift", "rs", "zip": return Color("orange-text")
        case "json", "js", "jsx", "mjs", "cjs": return Color("yellow-text")
        case "ts", "tsx", "html", "png", "jpg", "jpeg", "gif", "svg", "webp": return Color("accent-text")
        case "css", "scss": return Color("violet-text")
        case "sh", "zsh", "bash", "vue": return ZerosColor.additionText
        case "yml", "yaml", "rb": return ZerosColor.deletionText
        default: return ZerosColor.secondary
        }
    }
}

/// A finished run folded into one sentence: "Explored 4 files, ran 2 commands · 1m 40s". Open to see each step.
private struct RunHeader: View {
    let group: TranscriptGroup
    let open: Bool
    let toggle: () -> Void

    private var summary: String {
        let faces = group.entries.compactMap { $0.tool?.face }
        let sentence = runSummary(faces)
        // From the first step's start to the last step's end, where the steps say when they settled.
        let starts = group.entries.compactMap(\.createdAt)
        let ends = starts + faces.compactMap(\.settledAt)
        // A row's own time comes from the server unchecked: a span that doesn't fit leaves the time out.
        guard let first = starts.min(), let last = ends.max() else { return sentence }
        let (span, overflow) = last.subtractingReportingOverflow(first)
        guard !overflow, let duration = runDuration(milliseconds: span) else { return sentence }
        return sentence + " · " + duration
    }

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Image("lucide-chevron-right").font(.caption).foregroundStyle(ZerosColor.secondary)
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .accessibilityHidden(true)
                Text(summary).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }
}

private func disclosure<Label: View>(_ id: String, expanded: Binding<Set<String>>,
                                     @ViewBuilder label: () -> Label) -> some View {
    Button {
        if !expanded.wrappedValue.insert(id).inserted { expanded.wrappedValue.remove(id) }
    } label: {
        HStack(spacing: 6) {
            label()
            // Closed points right and open points down, as on the Chat board.
            Image(expanded.wrappedValue.contains(id) ? "lucide-chevron-down" : "lucide-chevron-right")
                .font(.caption).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
        }
        .frame(minHeight: 44).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityValue(expanded.wrappedValue.contains(id) ? "Expanded" : "Collapsed")
}

/// Under a finished answer, as on the Chat board: copy and share it as bare icons, and how long the turn took at the
/// end of the line.
private struct TurnFooterBar: View {
    let footer: TurnFooter
    let copy: (String) -> Void

    var body: some View {
        HStack(spacing: 0) {
            // The hidden icon leaves the label empty, so each names itself.
            Button { copy(plainText(markdown: footer.markdown)) } label: { icon("lucide-copy") }
                .accessibilityLabel("Copy answer")
            ShareLink(item: plainText(markdown: footer.markdown)) { icon("lucide-share") }
                .accessibilityLabel("Share answer")
            Spacer(minLength: 8)
            if let summary = footer.summary {
                Text(summary).font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .buttonStyle(.plain)
        // The first icon lines up with the text above; its target reaches out past the margin.
        .padding(.leading, -15)
        .padding(.top, 2).padding(.bottom, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("turn-footer")
    }

    private func icon(_ name: String) -> some View {
        Image(name).font(.footnote).foregroundStyle(ZerosColor.secondary)
            .frame(width: 44, height: 44).contentShape(.rect)
            .accessibilityHidden(true)
    }
}

/// What the finished turn changed, as the Finished board draws it: "Changes" with a count, then each file under a
/// hairline with a letter for modified or deleted and its lines added and removed.
private struct FinishedChanges: View {
    let changes: [TurnChange]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("Changes").font(.callout).foregroundStyle(ZerosColor.ink)
                    .accessibilityAddTraits(.isHeader)
                Text(verbatim: "\(changes.count)").font(.callout).foregroundStyle(ZerosColor.secondary)
            }
            .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)
            ForEach(Array(changes.prefix(20).enumerated()), id: \.offset) { _, change in
                HStack(spacing: 12) {
                    Text(verbatim: change.deleted ? "D" : "M")
                        .boardFont(11, weight: .semibold, design: .monospaced, relativeTo: .caption2)
                        .foregroundStyle(change.deleted ? ZerosColor.deletionText : Color("yellow-text"))
                        .frame(width: 20, alignment: .leading)
                        .accessibilityLabel(change.deleted ? Text("Deleted") : Text("Modified"))
                    Text(verbatim: change.file).font(.callout).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    HStack(spacing: 8) {
                        Text(verbatim: "+\(change.added)").foregroundStyle(ZerosColor.additionText)
                        Text(verbatim: "−\(change.removed)").foregroundStyle(ZerosColor.deletionText)
                    }
                    .font(ZerosType.toolTarget).fixedSize()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text("\(change.added) lines added, \(change.removed) removed"))
                }
                .padding(.trailing, 16).padding(.vertical, 6)
                .frame(minHeight: 45)
                .overlay(alignment: .top) { Rectangle().fill(ZerosColor.ink.opacity(0.08)).frame(height: 1) }
                .padding(.leading, 16)
                .accessibilityElement(children: .combine)
            }
            if changes.count > 20 {
                Text("\(changes.count - 20) more files").font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color("bg3"), in: .rect(cornerRadius: 20))
        .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(ZerosColor.ink.opacity(0.07)) }
        .padding(.top, 4).padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("finished-changes")
    }
}

/// The card a long press lifts above a message's menu: its first blocks on the message surface, at most 360 pt tall.
private struct MessagePreview: View {
    let blocks: [MarkdownBlock]
    /// The message's width in the chat; the card adds its padding around it.
    let width: CGFloat

    var body: some View {
        TranscriptMarkdown(blocks: Array(blocks.prefix(3)))
            .frame(width: max(width, 240) - 24, alignment: .leading)
            .padding(14)
            .frame(maxHeight: 360, alignment: .top)
            .clipped()
            .background(ZerosColor.surface)
    }
}

/// "Select text" from a message's menu: the whole message, free to select any part of it.
private struct SelectTextSheet: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableText(text: text)
                .padding(.horizontal, 16)
                .background(ZerosColor.canvas)
                .navigationTitle("Select text")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Close", systemImage: "xmark") { dismiss() }
                    }
                }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

private struct SelectableText: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(ZerosColor.ink)
        view.textContainerInset = UIEdgeInsets(top: 12, left: 0, bottom: 12, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.accessibilityIdentifier = "select-text"
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        if view.text != text { view.text = text }
    }
}

/// What the plan card can do: answer the set-aside plan through the send queue, once.
struct PlanActions {
    /// A message of yours is still on its way, so the card waits rather than answer twice.
    let busy: Bool
    /// The last answer couldn't be saved to send.
    let failed: Bool
    let answer: (String, CloudPromptPlanDecision) -> Void
}

/// A plan from Plan mode, as drawn on the Chat board: one card with an orange edge, the numbered plan, and its
/// actions bottom right when the phone can answer it.
private struct PlanCard: View {
    let review: TranscriptPlan
    let actions: PlanActions?
    let copy: (String) -> Void

    var body: some View {
        NeedsYouCard(icon: "lucide-list-todo", title: "Plan", waiting: review.pending, badge: "Review") {
            TranscriptMarkdown(blocks: review.blocks, copy: copy)
            if review.text.truncated {
                Text("Plan truncated").font(.footnote).foregroundStyle(ZerosColor.secondary)
            }
            if let actions, review.pending, let id = review.reviewID {
                CardActions { buttons(actions, id) }.disabled(actions.busy)
                if actions.failed {
                    Text("Couldn’t send your answer. Try again.").font(.footnote).foregroundStyle(Color("red-text"))
                }
            } else if review.pending {
                Text("Answer this plan in Zeros on your Mac.").font(.footnote).foregroundStyle(ZerosColor.secondary)
            }
        }
        .accessibilityIdentifier("plan-card")
    }

    @ViewBuilder private func buttons(_ actions: PlanActions, _ id: String) -> some View {
        Button { actions.answer(id, .reject) } label: { ActionTitle("Edit plan") }
            .buttonStyle(.glass).foregroundStyle(ZerosColor.ink)
            .accessibilityHint("Keeps the agent in Plan mode so you can ask for changes")
        Button { actions.answer(id, .approve) } label: { ActionTitle("Approve and build") }
            .buttonStyle(.glassProminent).tint(.white).foregroundStyle(.black)
    }
}

/// The top of a chat's history, as on the board: when and where the session began, so there is nothing above it to
/// look for.
struct SessionStart: View {
    let summary: CloudChatSummary?
    let options: CloudAgentOptions?

    var body: some View {
        let fields = summary?.fields ?? [:]
        VStack(spacing: 2) {
            if let started = SessionStartText.started(fields) {
                Text("Session started \(started, format: .dateTime.day().month(.wide).hour().minute())")
            } else {
                Text("Start of the session")
            }
            Text(verbatim: SessionStartText.place(fields, options: options))
        }
        .font(.footnote)
        .foregroundStyle(ZerosColor.secondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("session-start")
    }
}

/// One quiet, centred line at the top of the history, as on the Send board: "Updating…" while the saved copy is caught
/// up, or why earlier messages aren't shown, with Retry where it can.
private struct HistoryLine: View {
    let text: LocalizedStringKey
    var image: String? = nil
    /// The icon's colour: tone goes only on the icon.
    var tone = ZerosColor.secondary
    var busy = false
    var retry: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 6) {
            if busy { ProgressView().controlSize(.mini) }
            if let image { Image(image).foregroundStyle(tone).accessibilityHidden(true) }
            Text(text).fixedSize(horizontal: false, vertical: true)
            if let retry {
                // A drawn dot, not the "·" glyph: the glyph's few pixels fail the contrast audit at any colour.
                Circle().fill(ZerosColor.secondary).frame(width: 3, height: 3).accessibilityHidden(true)
                Button("Retry", action: retry)
                    .buttonStyle(.plain).fontWeight(.medium).foregroundStyle(Color("accent-text"))
                    .frame(minHeight: 44).contentShape(.rect)
            }
        }
        .font(.footnote)
        .foregroundStyle(ZerosColor.secondary)
        .frame(maxWidth: .infinity, minHeight: 32)
        // Retry stays its own button for VoiceOver; a line without one reads as one sentence.
        .accessibilityElement(children: retry == nil ? .combine : .contain)
    }
}

/// A centred line between two hairlines, as the boards mark a moment in the chat: "Stopped by you · 9:41",
/// "Plan mode".
private struct LineDivider<Words: View>: View {
    var identifier = ""
    @ViewBuilder let words: () -> Words

    var body: some View {
        HStack(spacing: 10) {
            line
            // Only the words are read and audited: an element that took in the faint lines failed Contrast on them
            // (run 50380507047).
            words()
                .font(.footnote).foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.center)
                .layoutPriority(1)
                .accessibilityIdentifier(identifier)
            line
        }
        .padding(.vertical, 6)
    }

    private var line: some View {
        Rectangle().fill(Color("border2")).frame(height: 0.5).accessibilityHidden(true)
    }
}

/// One quiet line after a Stop that ended nothing here.
private struct StopNoteLine: View {
    let note: ChatSender.StopNote

    var body: some View {
        Label {
            switch note {
            case .alreadyFinished: Text("Already finished. Nothing to stop.")
            case .newerTurn: Text("A new turn started on another device.")
            }
        } icon: {
            Image("lucide-info").accessibilityHidden(true)
        }
        .font(.subheadline)
        .foregroundStyle(ZerosColor.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 4)
        .accessibilityIdentifier("stop-note")
    }
}

/// One line under the title, as on the Send board: a quiet capsule, the words in full ink and the icon quiet, tone only
/// on the icon.
private struct ChatNotice: View {
    enum Kind: Equatable {
        /// With the time the chat was last read in this launch, when there is one.
        case offline(Date?)
        case refreshFailed
        case asleep
    }

    let kind: Kind
    let retry: () async -> Void

    var body: some View {
        HStack(spacing: 9) {
            switch kind {
            case .offline(let saved):
                line(image: "lucide-wifi-off") {
                    if let saved {
                        Text("Offline · saved \(saved, format: .dateTime.hour().minute())")
                    } else {
                        Text("Offline")
                    }
                }
            case .refreshFailed:
                line(image: "lucide-circle-alert", tone: Color("orange-text")) { Text("Couldn’t refresh") }
                Spacer(minLength: 8)
                Button("Retry") { Task { await retry() } }
                    .buttonStyle(.plain).foregroundStyle(Color("accent-text"))
                    .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            case .asleep:
                line(image: "lucide-moon") { Text("Asleep · sending wakes it") }
            }
        }
        .font(.subheadline)
        .padding(.leading, 14).padding(.trailing, 16)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-notice")
    }

    private func line<Words: View>(image: String, tone: Color = ZerosColor.secondary,
                                   @ViewBuilder text: () -> Words) -> some View {
        Label {
            text().foregroundStyle(ZerosColor.ink).fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(image).foregroundStyle(tone).accessibilityHidden(true)
        }
    }
}

/// Where the chat is scrolled to, kept as you scroll and read when you leave it, and the jumps bringing it to where it
/// opens. A class, so updating it redraws nothing.
@MainActor private final class ScrollTrack {
    /// The first group on screen.
    var topGroup: String?
    /// Where the last scroll stopped: the group then first on screen, or nil at the end.
    var place: String?
    /// A scroll stopped on this visit. Until one does, a chat you only looked at keeps the place it opened at.
    var moved = false
    /// A scroll is under way: yours, or an animated jump.
    var scrolling = false
    /// The last scroll was a jump to the latest, until you scroll yourself.
    var toLatest = false
    /// The repeated jumps that bring the chat to where it opens, while rows settle. A jump you ask for ends them.
    var settling: Task<Void, Never>?
}
