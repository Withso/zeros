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
    /// The screen's own bottom inset: the home indicator's, or the keyboard's while it shows.
    @State private var safeBottom: CGFloat = 0
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var shown: PendingWorkspace? { unavailable ? nil : draft.pending ?? last }

    var body: some View {
        VStack(spacing: 0) {
            if let pending = shown {
                // Scrolls at the largest text sizes, where the card and composer take most of the screen. A fixed
                // distance under the bar, as on the board, so it stays put while the card opens and closes.
                ScrollView {
                    PendingStart(pending: pending).frame(maxWidth: .infinity)
                        .padding(.top, typeSize.isAccessibilitySize ? 24 : 120).padding(.bottom, 24)
                }
                .scrollBounceBehavior(.basedOnSize)
                // The card and composer take their full height first, and the top scrolls in what is left. Offered half
                // the screen, as the stack offers each part by default, the card was squeezed at the largest text size
                // and its words ran up out of it and under Retry (runs 50426178028 and 50445008219).
                PendingComposerArea(scope: scope, pending: pending, safeBottom: safeBottom)
                    .layoutPriority(1)
            } else {
                // The workspace was made but its session can't open here: access ended meanwhile.
                WorkspaceGone { dismiss() }
            }
        }
        // Where the card and composer are taller than the screen, as with the keyboard up at the largest text sizes on
        // a small iPhone, they keep to the bottom: the composer stays above the keyboard and the card's top goes under
        // the bar instead.
        .frame(maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
        .readsBottomInset(into: $safeBottom)
        .background(ZerosColor.canvas)
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if shown != nil {
                ToolbarItem(placement: .principal) { title }
                ToolbarItem(placement: .topBarTrailing) { menu }
            }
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
                Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.quiet)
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
        VStack(spacing: 8) {
            RepositoryLogo(repository: pending.request.repository, side: 36)
            Text("New workspace in \(pending.request.repository.repositoryName)").font(.subheadline)
            // Secondary, not the board's quieter grey: small quiet text fails the contrast audit.
            Text(verbatim: place).font(.footnote)
        }
        .foregroundStyle(ZerosColor.secondary)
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
    /// The screen's bottom inset, read on the screen itself.
    let safeBottom: CGFloat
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
        // As on the board: the composer 14pt from the screen's sides and 25pt from its bottom edge.
        .padding(.horizontal, 14).padding(.bottom, BottomGap.of(safeBottom))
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

    /// The board's 60pt glass pill: + and the mic in quiet discs around "Add to queue…". With words in it the mic
    /// steps back to a plain icon beside the white Send disc.
    private var composer: some View {
        @Bindable var draft = draft
        return VStack(alignment: .leading, spacing: 0) {
            if !draft.attachments.isEmpty { AttachmentStrip(store: draft) }
            HStack(alignment: .bottom, spacing: 0) {
                AttachmentAddMenu(composer: draft).padding(.leading, 9).padding(.bottom, 8)
                TextField("Add to queue…", text: $draft.text, axis: .vertical)
                    .lineLimit(1...8)
                    .focused($focused)
                    .padding(.leading, 8).padding(.vertical, 19)
                    .accessibilityIdentifier("pending-composer")
                trailing.padding(.trailing, 7).padding(.bottom, 8)
            }
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 30))
        .onChange(of: draft.text) { if !draft.attachments.isEmpty { draft.refit() } }
    }

    @ViewBuilder private var trailing: some View {
        HStack(spacing: 0) {
            Button { focused = false; Task { await voice.start() } } label: {
                if hasContent {
                    Image("lucide-mic").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                        .frame(width: 44, height: 44).contentShape(.rect).accessibilityHidden(true)
                } else {
                    ComposerDisc(image: "lucide-mic")
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
            if hasContent {
                let canQueue = draft.canQueue && !pending.made
                Button { draft.queue(in: scope) } label: { ComposerAction(kind: .send) }
                    .buttonStyle(.plain)
                    .disabled(!canQueue).opacity(canQueue ? 1 : 0.4)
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
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight: CGFloat = 44

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var canRetry: Bool { pending.failure != nil && !pending.running && !pending.made && !pending.messages.isEmpty }
    private var stacked: Bool { QueueCardRow.stacks(typeSize) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let top = QueueCardRow.layout(stacked)
            top {
                Button(action: toggle) { header }
                    .buttonStyle(.plain)
                    .accessibilityHint(expanded ? "Hides queued messages" : "Shows queued messages")
                    .accessibilityIdentifier("pending-card")
                if canRetry {
                    // Accent text, as the board draws the card's action, then the chevron that opens the card.
                    HStack(spacing: 0) {
                        QueueCardStyle.action("Retry", id: "retry-create") { draft.retry(in: scope) }
                        if !stacked {
                            QueueCardStyle.chevron(open: expanded)
                                .padding(.horizontal, 6).frame(minHeight: 44).contentShape(.rect)
                                .onTapGesture(perform: toggle)
                        }
                    }
                    .padding(stacked ? .leading : .trailing, stacked ? QueueCardStyle.words - 4 : 8)
                    .padding(.bottom, stacked ? 6 : 0)
                }
            }
            // The board's line says only that the workspace wasn't made; a refusal also says why.
            if let failure = pending.failure, failure != .unreachable {
                Text(failure.message).boardFont(13).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, QueueCardStyle.words).padding(.trailing, 14).padding(.bottom, 10)
            }
            if expanded && !pending.messages.isEmpty {
                List {
                    ForEach(Array(pending.messages.enumerated()), id: \.element.id) { index, message in
                        row(message, first: index == 0)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .frame(height: min(CGFloat(pending.messages.count) * rowHeight, 224))
            }
        }
        .queueCardSurface()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Queued messages")
    }

    private func toggle() {
        withAnimation(.snappy) { expanded.toggle() }
    }

    /// One line, as on the board. Neither part is held to one line: at larger text each wraps in its place, since a
    /// line limit fails the Dynamic Type and clipped-text audits. At accessibility sizes they stack instead.
    private var header: some View {
        HStack(spacing: QueueCardStyle.gap) {
            Group {
                if pending.failure == nil {
                    ProgressView().controlSize(.small).tint(ZerosColor.secondary)
                } else {
                    Image("lucide-circle-alert").font(.footnote).foregroundStyle(Color("red-text"))
                }
            }
            .frame(width: QueueCardStyle.icon)
            .accessibilityHidden(true)
            let words = QueueCardRow.words(stacked)
            words {
                Text(pending.failure == nil ? "Creating workspace" : "Not sent")
                    .boardFont(14, weight: .medium).foregroundStyle(ZerosColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                // Secondary, not the board's quieter grey: on the card the quieter grey fails the contrast audit.
                subtitle.boardFont(13).foregroundStyle(ZerosColor.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if !canRetry || stacked { QueueCardStyle.chevron(open: expanded) }
        }
        .padding(.leading, QueueCardStyle.lead).padding(.trailing, canRetry && !stacked ? 0 : 14)
        .padding(.vertical, stacked ? 10 : 0)
        .frame(minHeight: 44).contentShape(.rect)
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
        QueueCardMessage(text: message.text, attachments: message.attachments.map(\.name)) {
            if first && canRetry {
                QueueCardIcon(image: "lucide-circle-arrow-up", label: "Send now") { draft.retry(in: scope) }
            }
            if !pending.made {
                QueueCardIcon(image: "lucide-pencil", label: "Edit") { draft.edit(message.id) }
                    .accessibilityIdentifier("edit-pending-" + message.id)
                QueueCardIcon(image: "lucide-trash-2", label: "Delete") { draft.remove(message.id) }
            }
        }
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

/// A queue card's top row, as on the Send board: the header, then the card's action, on one line, with the title and
/// subtitle side by side. At accessibility text sizes one line has no room for them (run 50426178028 recorded the
/// subtitle squeezed to a letter a line, spilling over the screen), so the title and subtitle stack and the action
/// moves under the header.
enum QueueCardRow {
    static func stacks(_ size: DynamicTypeSize) -> Bool { size.isAccessibilitySize }

    /// The header and the action.
    static func layout(_ stacked: Bool) -> AnyLayout {
        stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 8))
    }

    /// The title and subtitle.
    static func words(_ stacked: Bool) -> AnyLayout {
        stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
    }
}
