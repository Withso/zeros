import SwiftUI
import ZerosCore

/// Which chat a workspace opens on.
enum SessionOpening {
    /// The chat that waits for you, else the one you looked at last on this phone, else the one that changed last. A
    /// closed chat opens only when there is no other.
    static func chat(of chats: [CloudChatSummary], waiting: Set<String>, last: String?) -> String? {
        let open = chats.filter { !isClosed($0) }
        let candidates = open.isEmpty ? chats : open
        if let asking = candidates.filter({ waiting.contains($0.id) }).max(by: isOlder) { return asking.id }
        if let last, candidates.contains(where: { $0.id == last }) { return last }
        return candidates.max(by: isOlder)?.id
    }

    private static func isClosed(_ chat: CloudChatSummary) -> Bool { chat.fields["archived"] == .bool(true) }

    private static func isOlder(_ left: CloudChatSummary, _ right: CloudChatSummary) -> Bool { changed(left) < changed(right) }

    private static func changed(_ chat: CloudChatSummary) -> Double {
        switch chat.fields["updatedAt"] ?? chat.fields["createdAt"] {
        case .integer(let value): Double(value)
        case .number(let value): value
        default: 0
        }
    }
}

/// A workspace opened from Home or a link: its chat takes this screen's place as soon as it is known which one that is.
/// Until then it looks like the chat that comes, down to its title and message field, so nothing moves when it does.
struct SessionOpener: View {
    let scope: OrganizationStores
    let key: ChatCacheKey.Workspace
    /// This screen took the place of another one, which the stack has to show before a chat can take its place in turn: a chat
    /// that comes in the same update never shows. From Home it does, and there it has to be the same update, for a chat that
    /// comes while this screen slides in would end the slide.
    var waits = false
    let open: (ChatCacheKey, Bool) -> Void
    @State private var focused = false
    @State private var choosing: Task<Void, Never>?
    private var draft: OpeningDraft { workspaces.openingDraft(key) }
    @State private var moveFailed = false
    @State private var retryOnFailure = false
    @State private var safeBottom = BottomGap.ofWindow
    @Environment(\.scenePhase) private var scenePhase

    private var row: CloudWorkspaceDocument? { workspaces.document(key) }
    private var name: String { row.map { $0.title ?? $0.name } ?? "" }
    private var workspaces: WorkspaceStore { scope.workspaces }
    private var detail: Resource<WorkspaceDetail>? { workspaces.detail(key) }

    private enum Next: Equatable { case chat(String), first }

    private var next: Next? {
        guard let list = workspaces.sessions(in: key), let chats = list.value?.chats else { return nil }
        let last = scope.chats.lastShown(in: key)
        let pending = workspaces.waitingChats(in: key)
        let waiting = workspaces.hasSavedSessions(in: key) && last != nil ? [] : scope.chats.waiting(in: key)
        if let last, pending.contains(last), waiting.isEmpty { return .chat(last) }
        if let id = SessionOpening.chat(of: chats, waiting: waiting, last: last) {
            return .chat(id)
        }
        if let first = pending.first { return .chat(first) }
        return list.loading || workspaces.hasSavedSessions(in: key) ? nil : .first
    }

    private var failed: Bool {
        detail?.value == nil ? detail?.failed == true
            : workspaces.sessions(in: key)?.value == nil && workspaces.sessions(in: key)?.failed == true
    }

    /// One line in the middle, where no chat comes.
    private var quiet: LocalizedStringKey? {
        // What was said there can still be read, so this stands only where there is no chat.
        if case .unavailableInThisVersion = detail?.value, next == .first || failed { return "Not available in this version" }
        if failed { return scope.chats.online ? "Couldn’t load this chat" : "You’re offline" }
        return next == .first && !workspaces.canStartSession(in: key) ? "No chats yet" : nil
    }

    var body: some View {
        Group {
            if moveFailed {
                QuietScreen(line: "Couldn’t load this chat", button: "Try again") { choose(next) }
            } else if let quiet {
                if failed, quiet != "Not available in this version" {
                    QuietScreen(line: quiet, button: "Try again") { Task { await workspaces.openWorkspace(key) } }
                } else {
                    QuietScreen(line: quiet)
                }
            } else {
                // Two requests are still to come, so the lines slide in with the page. A saved chat is found sooner than this.
                SessionSkeleton(delay: .milliseconds(150))
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if (quiet == nil || moveFailed) && scope.mayWrite(in: key) { field }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .readsBottomInset(into: $safeBottom)
        .background(ZerosColor.canvas)
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if quiet == nil {
                ToolbarItem(placement: .principal) {
                    SessionTitleLabel(title: name, repository: row?.repository.repositoryName ?? "", detail: detailWords, status: .idle)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { } label: { Label { Text("More") } icon: { Image("lucide-ellipsis") } }.disabled(true)
                }
            }
        }
        .onChange(of: scope.chats.online) { _, online in
            // The offline request may still be finishing as the path comes back.
            retryOnFailure = online && scenePhase == .active && next == nil
            retryIfNeeded()
        }
        .onChange(of: failed) { retryIfNeeded() }
        .onDisappear { retryOnFailure = false; choosing?.cancel() }
        .onChange(of: next, initial: true) { _, next in choose(next) }
    }

    private func choose(_ next: Next?) {
        if next != nil { retryOnFailure = false }
        choosing?.cancel()
        guard waits || !draft.isEmpty else {
            if let chat = destination(next) { open(chat, focused) }
            return
        }
        choosing = Task {
            guard !Task.isCancelled, let next else { return }
            let chat: ChatCacheKey
            if let id = draft.destination {
                chat = ChatCacheKey(workspace: key, chatID: id)
                if draft.started { workspaces.resumeOpening(chat) }
            } else if let chosen = destination(next) {
                chat = chosen
            } else { return }
            if !draft.isEmpty, scope.mayWrite(in: key) {
                guard scope.authorizes(.chat(chat)), !workspaces.isClosed(chat),
                      let composer = scope.chats.store(for: chat)?.composer else {
                    moveFailed = true
                    return
                }
                await composer.load()
                guard !Task.isCancelled else { return }
                guard scope.authorizes(.chat(chat)), scope.mayWrite(in: key), !workspaces.isClosed(chat),
                      await draft.move(to: composer, startedHere: workspaces.session(chat) == nil) else {
                    if !Task.isCancelled { moveFailed = true }
                    return
                }
            }
            guard !Task.isCancelled, scope.authorizes(.chat(chat)) else { return }
            open(chat, focused)
        }
    }

    private func retryIfNeeded() {
        guard retryOnFailure, failed, scenePhase == .active else { return }
        retryOnFailure = false
        Task { await workspaces.openWorkspace(key) }
    }

    private func destination(_ next: Next?) -> ChatCacheKey? {
        switch next {
        case .chat(let id): ChatCacheKey(workspace: key, chatID: id)
        case .first: workspaces.startSession(in: key)
        case nil: nil
        }
    }

    private var detailWords: String {
        row?.state == .known(.stopped) && row?.archivedAt == nil ? String(localized: "Asleep") : ""
    }

    private var field: some View {
        SessionFieldPlace(draft: draft, focused: $focused, workspace: key.workspaceID)
            .padding(.top, SessionMetrics.dockGap)
            .padding(.bottom, ComposerSize.bottomGap(safeBottom))
    }
}

/// The same text input and selection as in a chat. No message can leave until there is a destination.
private struct SessionFieldPlace: View {
    @Bindable var draft: OpeningDraft
    @Binding var focused: Bool
    let workspace: String

    private var isOpen: Bool { focused || !draft.items.isEmpty }

    var body: some View {
        field
            .modifier(ComposerGlass(open: isOpen))
            .contentShape(.accessibility, .rect)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("opening-composer")
            .padding(.horizontal, isOpen ? ComposerSize.openMargin : ComposerSize.fieldMargin)
    }

    @ViewBuilder private var field: some View {
        if isOpen {
            VStack(spacing: 0) {
                if !draft.items.isEmpty {
                    ComposerTiles(items: draft.items, waits: [:], thumbnails: draft.thumbnails, flying: [],
                                  actions: ComposerTileActions(open: { _ in }, remove: draft.remove, retry: { _ in },
                                                               move: draft.reorder, usePictures: { _ in }))
                        .padding(.vertical, ComposerTiles.gap)
                }
                ComposerTextView(text: $draft.text, selection: $draft.selection, isEditing: $focused,
                                 placeholder: String(localized: "Send follow up"), workspace: workspace,
                                 pillMenu: { _, _ in nil }, key: { _ in false }, pastes: { _ in },
                                 pastesLong: draft.paste, overflows: { _ in })
                    .padding(.top, draft.items.isEmpty ? ComposerSize.wordsTop : 0)
                HStack(spacing: ComposerSize.buttonGap) {
                    plus
                    Spacer(minLength: 0)
                    microphone
                    send
                }
                .composerButtonBar()
            }
        } else {
            HStack(spacing: ComposerSize.buttonGap) {
                plus
                Button { focused = true } label: {
                    Text(verbatim: draft.text.isBlank ? String(localized: "Send follow up") : draft.text.copied)
                        .font(.body).foregroundStyle(draft.text.isBlank ? ZerosColor.secondary : ZerosColor.ink)
                        .lineLimit(1).minimumScaleFactor(draft.text.isBlank ? 0.5 : 1)
                        .frame(maxWidth: .infinity, minHeight: ComposerSize.fieldHeight, alignment: .leading)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Message")
                .accessibilityIdentifier("composer-field")
                microphone
                if !draft.text.isBlank { send }
            }
            .composerClosedRow()
        }
    }

    private var plus: some View {
        ComposerPlus().composerTouch(ComposerSize.fieldButton).accessibilityHidden(true)
    }

    private var microphone: some View {
        ComposerRoundFace(image: "lucide-mic", side: ComposerSize.fieldButton, filled: !isOpen)
            .composerTouch(ComposerSize.fieldButton).accessibilityHidden(true)
    }

    private var send: some View {
        ComposerSendButton(face: .send, isOn: false, side: ComposerSize.fieldButton) {}
    }
}
