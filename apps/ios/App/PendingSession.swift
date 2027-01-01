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
                ToolbarItem(placement: .topBarTrailing) { WorkspaceWaitingMenu() }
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
        Text("New workspace").font(.headline).lineLimit(1)
            .accessibilityIdentifier("pending-title")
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
    @State private var focused = false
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
                ComposerInlineDictation(voice: voice, text: draft.fieldText, selection: draft.selection,
                                         tiles: draft.attachments.isEmpty ? nil : AttachmentStrip(store: draft, session: true),
                                         cancel: voice.cancel, finish: keepSpoken)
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
                NewSessionEditor(text: $draft.fieldText, selection: $draft.selection, focused: $focused, expanded: false,
                                 ready: draft.canQueue && !pending.made && !pending.checking, send: queue,
                                 paste: draft.pasteFiles, overflows: { _ in }, identifier: "pending-composer",
                                 placeholder: String(localized: "Add to queue…"))
                    .padding(.vertical, 19)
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
                let canQueue = draft.canQueue && !pending.made && !pending.checking
                Button(action: queue) { ComposerAction(kind: .send) }
                    .buttonStyle(.plain)
                    .disabled(!canQueue).opacity(canQueue ? 1 : 0.4)
                    .accessibilityLabel("Add to queue").accessibilityIdentifier("send")
            }
        }
    }

    private func queue() {
        guard draft.pending?.round == pending.round, draft.canQueue, !pending.made, !pending.checking else { return }
        draft.queue(in: scope)
        ComposerPasteOffer.shared.sentFromWorkspace()
    }

    private func keepSpoken() {
        guard let leaving = voice.leave() else { return }
        let draft = draft, scope = scope, round = pending.round
        let before = draft.fieldText, insertion = draft.selection
        let starts = draft.starts.map(\.id)
        Task {
            let words = await leaving.value
            guard !words.isEmpty, scope.canStartWorkspace, scope.authorizes(.creating(scope.key)) else { return }
            if draft.handed(round) || (draft.pending == nil && draft.starts.map(\.id) == starts) {
                draft.keep(spoken: words, in: scope, from: round)
            } else if draft.pending?.round == round {
                let unchanged = draft.fieldText == before && draft.selection == insertion
                let range = unchanged ? insertion : NSRange(location: draft.text.utf16.count, length: 0)
                let edit = ComposerSpeech(words, in: draft.fieldText, at: range).edit
                draft.fieldText = edit.text
                if unchanged { draft.selection = NSRange(location: edit.cursor, length: 0) }
                if !draft.attachments.isEmpty { draft.refit() }
            }
        }
    }
}

extension PendingWorkspace {
    var waitingWords: [String] { messages.map(\.waitingWords) }

    func waitingReason(at date: Date) -> String {
        switch failure {
        case nil: WorkspaceProgress.creating(since: since, at: date)
        case .noSession: String(localized: "Session didn’t start")
        case .uncertain, .unreachable: String(localized: "Not sure if it was made")
        default: String(localized: "Not sent")
        }
    }
}

private struct PendingCard: View {
    let scope: OrganizationStores
    let pending: PendingWorkspace
    @State private var admitted: [String] = []

    private var draft: WorkspaceDraft { scope.newWorkspace }
    private var canRetry: Bool { pending.failure != nil && !pending.running && !pending.made && !pending.messages.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let since = pending.failure == nil ? pending.since : nil
            WorkspaceWaitClock(since: since) { date in
                let rows = pending.messages.map {
                    SessionQueuedMessage(pending: $0, editable: !pending.made, retry: canRetry && $0.id == pending.messages.first?.id)
                }
                WorkspaceWaitingCard(preview: pending.made && !admitted.isEmpty ? admitted : pending.waitingWords,
                                     rows: rows, reason: pending.waitingReason(at: date), moving: pending.failure == nil,
                                     since: since, error: pending.failure != nil, act: handle) {
                    if canRetry {
                        QueueCardStyle.action("Retry", id: "retry-create") { draft.retry(in: scope) }
                    }
                }
            }
            .onChange(of: pending, initial: true) {
                if !pending.made { admitted = pending.waitingWords }
            }
            if let failure = pending.failure, failure != .unreachable, failure != .uncertain {
                Text(failure.message).boardFont(13).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, QueueCardStyle.words)
            }
        }
    }

    private func handle(_ action: SessionQueueRowAction) {
        guard let current = draft.pending, current.round == pending.round, !current.made else { return }
        switch action {
        case .edit(let id): draft.edit(id)
        case .delete(let id): draft.remove(id)
        case .copy(let id):
            if let message = current.messages.first(where: { $0.id == id }) { SessionClipboard.copy(message.text) }
        case .sendNow(let id):
            if canRetry, current.messages.first?.id == id { draft.retry(in: scope) }
        default: break
        }
    }
}
