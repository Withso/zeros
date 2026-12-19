import SwiftUI
import ZerosCore

/// A new workspace's session from the moment you send, as on the New workspace board (Decision 8): the message waits
/// in the card while the workspace is made and the agent starts, then the session itself takes this screen's place.
struct PendingSession: View {
    let scope: OrganizationStores
    /// Turns this screen into the session once it exists. False when you are no longer on it.
    let opened: (ChatCacheKey) -> Bool
    /// What the screen last showed. Going back hands its messages to the New workspace composer at once, and the
    /// screen keeps them while it slides away.
    @State private var last: PendingWorkspace?
    /// Its session couldn't open here.
    @State private var unavailable = false

    private var draft: WorkspaceDraft { scope.newWorkspace }

    var body: some View {
        VStack(spacing: 0) {
            if !unavailable, let pending = draft.pending ?? last {
                // Scrolls at the largest text sizes, where the card and composer take most of the screen.
                ScrollView {
                    PendingStart(pending: pending).frame(maxWidth: .infinity).padding(.vertical, 24)
                }
                .defaultScrollAnchor(.center, for: .alignment)
                .scrollBounceBehavior(.basedOnSize)
                // The card and composer take their full height first, and the top scrolls in what is left. Offered half
                // the screen, as the stack offers each part by default, the card was squeezed at the largest text size
                // and its words ran up out of it and under Retry (runs 50426178028 and 50445008219).
                PendingComposerArea(scope: scope, pending: pending)
                    .layoutPriority(1)
            } else {
                // The workspace was made but its session can't open here: access ended meanwhile.
                ContentUnavailableView {
                    Label { Text("Workspace not available") } icon: { Image("lucide-lock") }
                } description: {
                    Text("It was removed, or you no longer have access.")
                }
            }
        }
        // Where the card and composer are taller than the screen, as with the keyboard up at the largest text sizes on
        // a small iPhone, they keep to the bottom: the composer stays above the keyboard and the card's top goes under
        // the bar instead.
        .frame(maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
        .background(ZerosColor.canvas)
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { title }
            ToolbarItem(placement: .topBarTrailing) { menu }
        }
        .onChange(of: draft.pending, initial: true) { _, pending in
            if let pending { last = pending }
        }
        // The shell notes when this screen's route leaves the path; a camera over it doesn't count as leaving.
        .onChange(of: draft.opened, initial: true) { _, chat in
            guard let chat else { return }
            draft.opened = nil
            // The session takes this screen's place, which lets the workspace go as it leaves. Where it can't open,
            // nothing is left to wait for.
            guard !opened(chat) else { return }
            unavailable = true
            draft.leftPending()
        }
    }

    /// The session's title, as a session started here has it until the server names it, so it doesn't change when the
    /// session takes this screen's place. The workspace has no other sessions to switch to yet.
    private var title: some View {
        Menu {
            Picker("Sessions", selection: .constant(0)) { Text("New session").tag(0) }
                .pickerStyle(.inline)
        } label: {
            HStack(spacing: 6) {
                Text("New session").font(.headline).foregroundStyle(ZerosColor.ink).lineLimit(1)
                Image("lucide-chevron-down").font(.caption).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            .frame(maxWidth: 220, minHeight: 44).contentShape(.rect)
            .accessibilityShowsLargeContentViewer { Text("New session") }
        }
        .menuOrder(.fixed)
        .accessibilityLabel("New session")
        .accessibilityIdentifier("pending-title")
    }

    /// The workspace's ⋯ menu, as in any session: what it offers waits for the workspace to exist.
    private var menu: some View {
        Menu {
            Button {} label: { Label { Text("New session") } icon: { Image("lucide-square-pen") } }
                .disabled(true)
            Button {} label: { Label { Text("Workspace status") } icon: { Image("lucide-info") } }
                .disabled(true)
        } label: {
            Label { Text("Workspace menu") } icon: { Image("lucide-ellipsis") }
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Workspace menu")
    }
}

/// The top of the waiting session, as on the board: the repository's tile, then what is being made and from what.
private struct PendingStart: View {
    let pending: PendingWorkspace

    private var place: String {
        var parts: [String] = []
        if let branch = pending.branch { parts.append(String(localized: "From \(branch)")) }
        parts.append(String(localized: "Cloud"))
        if let agent = pending.agentName { parts.append(agent) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(spacing: 12) {
            RepositoryLogo(repository: pending.request.repository, side: 36)
            VStack(spacing: 4) {
                Text("New workspace in \(pending.request.repository.repositoryName)").font(.callout)
                // Secondary, not the board's quieter grey: small quiet text fails the contrast audit.
                Text(verbatim: place).font(.footnote)
            }
            .foregroundStyle(ZerosColor.secondary)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("pending-start")
    }
}

/// The card and the composer under a workspace on its way. What you write joins the card's messages.
private struct PendingComposerArea: View {
    let scope: OrganizationStores
    let pending: PendingWorkspace
    @State private var voice = VoiceInput()
    @FocusState private var focused: Bool
    @Environment(\.scenePhase) private var scenePhase

    private var draft: WorkspaceDraft { scope.newWorkspace }

    var body: some View {
        VStack(spacing: 8) {
            if pending.running || pending.made || pending.failure != nil || !pending.messages.isEmpty {
                PendingCard(scope: scope, pending: pending)
                    // Never squeezed. Where it gave way to share the height, the large text check read its words and
                    // the words above it as Dynamic Type only partly supported (run 50452679097); held to its full
                    // height, the same screen passed it (run 50449963920).
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            if let problem = voice.problem {
                VoiceProblemNotice(problem: problem) { voice.dismissProblem() }
            }
            if voice.active {
                VoiceBar(voice: voice, send: sendSpoken).transition(.opacity)
            } else {
                composer
            }
        }
        .padding(.horizontal, 12).padding(.bottom, 8)
        .animation(.snappy(duration: 0.25), value: pending.failure)
        .animation(.snappy(duration: 0.2), value: voice.active)
        // Said once, without moving focus, as the chat's card does.
        .onChange(of: pending.failure) { old, new in
            if old == nil, new != nil { AccessibilityNotification.Announcement(String(localized: "Not sent.")).post() }
        }
        // Words spoken before leaving the screen or the app are kept in the composer, never sent.
        .onChange(of: scenePhase) { _, phase in if phase != .active { keepSpoken() } }
        .onDisappear { keepSpoken() }
    }

    private var hasContent: Bool {
        !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.attachments.contains { $0.ready != nil }
    }

    private var composer: some View {
        @Bindable var draft = draft
        return VStack(alignment: .leading, spacing: 0) {
            if !draft.attachments.isEmpty { AttachmentStrip(store: draft) }
            HStack(alignment: .bottom, spacing: 0) {
                AttachmentAddMenu(composer: draft).padding(.leading, 4).padding(.bottom, 2)
                TextField("Add to queue…", text: $draft.text, axis: .vertical)
                    .lineLimit(1...8)
                    .focused($focused)
                    .padding(.vertical, 12)
                    .accessibilityIdentifier("pending-composer")
                trailing.padding(6)
            }
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
        .onChange(of: draft.text) { if !draft.attachments.isEmpty { draft.refit() } }
    }

    @ViewBuilder private var trailing: some View {
        HStack(spacing: 6) {
            Button { focused = false; Task { await voice.start() } } label: {
                Image("lucide-mic").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                    .accessibilityHidden(true)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.glass).buttonBorderShape(.circle)
            .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
            if hasContent {
                Button { draft.queue(in: scope) } label: {
                    Image(systemName: "arrow.up").font(.body.weight(.semibold)).frame(width: 32, height: 32)
                }
                .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
                .disabled(!draft.canQueue || pending.made)
                .accessibilityLabel("Add to queue").accessibilityIdentifier("send")
            }
        }
    }

    /// The tick: the words join anything already typed and join the queue as one message. Words that land once the
    /// screen has gone, or turned into its session, wait unsent: in that session, or in the New workspace composer.
    /// Either way they stay with the send this screen waited for, even if another began meanwhile.
    private func sendSpoken(_ words: String) {
        guard !words.isEmpty else { return }
        guard !voice.leftWhileFinishing, draft.pending?.round == pending.round, !draft.handed(pending.round) else {
            draft.keep(spoken: words, in: scope, from: pending.round)
            return
        }
        draft.text = VoiceText.join(draft.text, words)
        draft.queue(in: scope)
    }

    private func keepSpoken() {
        guard let leaving = voice.leave() else { return }
        let draft = draft, scope = scope, round = pending.round
        Task { draft.keep(spoken: await leaving.value, in: scope, from: round) }
    }
}

/// One compact card above the composer, as the chat's queue card: "Creating workspace 0:08 · zeros" while the
/// workspace is made, "Not sent · Workspace not created" with Retry when it wasn't. Tap to see the messages.
private struct PendingCard: View {
    let scope: OrganizationStores
    let pending: PendingWorkspace
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var canRetry: Bool { pending.failure != nil && !pending.running && !pending.made && !pending.messages.isEmpty }
    private var stacked: Bool { QueueCardRow.stacks(typeSize) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let top = QueueCardRow.layout(stacked)
            top {
                Button { withAnimation(.snappy) { expanded.toggle() } } label: { header }
                    .buttonStyle(.plain)
                    .accessibilityHint(expanded ? "Hides queued messages" : "Shows queued messages")
                    .accessibilityIdentifier("pending-card")
                if canRetry {
                    // A quiet glass button, as the Send board and control map draw the card's action.
                    Button("Retry") { draft.retry(in: scope) }
                        .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44)
                        .padding(stacked ? .leading : .trailing, 14).padding(.bottom, stacked ? 10 : 0)
                        .accessibilityIdentifier("retry-create")
                }
            }
            // The board's line says only that the workspace wasn't made; a refusal also says why.
            if let failure = pending.failure, failure != .unreachable {
                Text(failure.message).font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14).padding(.bottom, 10)
            }
            if expanded && !pending.messages.isEmpty {
                List {
                    ForEach(Array(pending.messages.enumerated()), id: \.element.id) { index, message in
                        row(message, first: index == 0)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .frame(height: min(CGFloat(pending.messages.count) * 56, 224))
            }
        }
        // A solid surface, not glass: glass makes the footnote text vibrant and it fails the contrast audit.
        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Queued messages")
    }

    /// One line, as on the board. Neither part is held to one line: at larger text each wraps in its place, since a
    /// line limit fails the Dynamic Type and clipped-text audits. At accessibility sizes they stack instead.
    private var header: some View {
        HStack(spacing: 8) {
            Group {
                if pending.failure == nil {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.red)
                }
            }
            .foregroundStyle(ZerosColor.secondary)
            .accessibilityHidden(true)
            let words = QueueCardRow.words(stacked)
            words {
                Text(pending.failure == nil ? "Creating workspace" : "Not sent")
                    .font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                subtitle.font(.footnote).foregroundStyle(ZerosColor.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Image(systemName: expanded ? "chevron.down" : "chevron.up").imageScale(.small).accessibilityHidden(true)
        }
        .padding(.leading, 14).padding(.trailing, canRetry && !stacked ? 0 : 14).padding(.vertical, stacked ? 10 : 0)
        .frame(minHeight: 48).contentShape(.rect)
    }

    @ViewBuilder private var subtitle: some View {
        let name = pending.request.repository.repositoryName
        switch pending.failure {
        case nil:
            if let since = pending.since {
                TimelineView(.periodic(from: since, by: 1)) { context in
                    let elapsed = Duration.seconds(max(0, context.date.timeIntervalSince(since).rounded(.down)))
                    Text("\(elapsed, format: .time(pattern: .minuteSecond)) · \(name)")
                }
            } else {
                Text(verbatim: name)
            }
        case .noSession?: Text("Session didn’t start")
        default: Text("Workspace not created")
        }
    }

    private func row(_ message: PendingMessage, first: Bool) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                if !message.text.isEmpty { Text(message.text).font(.subheadline) }
                if !message.attachments.isEmpty {
                    Label(message.attachments.map(\.name).formatted(.list(type: .and)), systemImage: "photo").font(.footnote)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
            .accessibilityElement(children: .combine)
            if first && canRetry {
                Button { draft.retry(in: scope) } label: {
                    Image("lucide-circle-arrow-up").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Send now")
            }
            if !pending.made {
                Button { draft.edit(message.id) } label: {
                    Image("lucide-pencil").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Edit")
                .accessibilityIdentifier("edit-pending-" + message.id)
                Button { draft.remove(message.id) } label: {
                    Image("lucide-trash-2").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Delete")
            }
        }
        .listRowBackground(Color.clear)
        .swipeActions(edge: .trailing) {
            if !pending.made {
                Button("Delete", systemImage: "trash", role: .destructive) { draft.remove(message.id) }
            }
        }
        // The same menu as a queued message in a chat.
        .contextMenu {
            if !pending.made {
                Button("Edit", systemImage: "pencil") { draft.edit(message.id) }
                if first && canRetry {
                    Button("Send now", systemImage: "arrow.up.circle") { draft.retry(in: scope) }
                }
                Button("Delete", systemImage: "trash", role: .destructive) { draft.remove(message.id) }
            }
        }
        // A container, so the row's name doesn't replace its buttons' own.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pending-" + message.id)
    }
}
