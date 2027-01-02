import SwiftUI
import ZerosCore

extension SessionModel {
    var newDraft: NewChatDraft { scope.chats.newDraft(in: workspace) }

    func composeChat(context: NewChatContext? = nil) {
        guard canStartChat, !showsNewChat, !newDraft.sending else { return }
        if sheet != nil {
            afterChats = true
            sheet = nil
            return
        }
        fieldFocused = false
        newContext = context
        showsNewChat = true
    }

    func leftSheet() {
        closedPill()
        if afterChats {
            afterChats = false
            composeChat()
        }
    }

    func earlierDraft() async -> ChatCacheKey? {
        guard canStartChat, let list = workspaces.sessions(in: workspace)?.value else { return nil }
        let excluded = Set(list.chats.map(\.id) + workspaces.waitingChats(in: workspace) + [key.chatID])
        guard let earlier = await scope.chats.earlierDraft(in: workspace, excluding: excluded),
              canStartChat, workspaces.session(earlier) == nil, workspaces.hasDraft(earlier),
              !workspaces.waitingChats(in: workspace).contains(earlier.chatID) else { return nil }
        return earlier
    }

    func restoreNewChat() async {
        let draft = newDraft
        await draft.load()
        // Only adopt a plain, unsent field. Loading another composer's files would resume its uploads.
        guard draft.loaded, showsNewChat, !draft.hasDraft, newContext == nil,
              let earlier = await earlierDraft(), !workspaces.hasSavedSessions(in: workspace),
              let queue = try? await scope.cache.sendQueue(earlier), queue.entries.isEmpty, queue.delivered == nil,
              (try? await scope.cache.attachments.draft(earlier)?.items.isEmpty) != false,
              canStartChat, showsNewChat, newContext == nil, !draft.hasDraft,
              let old = scope.chats.store(for: earlier), old.composer.items.isEmpty,
              old.editing == nil, !old.isVisible, !old.composer.isLeaving else { return }
        await old.composer.load()
        guard !Task.isCancelled, canStartChat, showsNewChat, newContext == nil, !draft.hasDraft,
              workspaces.session(earlier) == nil, !old.isVisible, old.editing == nil, !old.composer.isLeaving,
              !old.composer.text.isBlank, old.composer.items.isEmpty else { return }
        let words = old.composer.text
        draft.text = words
        draft.selection = NSRange(location: words.string.utf16.count, length: 0)
        await draft.settled()
        if draft.valid, !draft.problem, !old.isVisible, old.editing == nil, !old.composer.isLeaving,
           old.composer.text == words, old.composer.items.isEmpty { old.composer.clear() }
    }

    var workingChatName: String? {
        let id = workspace.workspaceID.lowercased()
        guard canStartChat, row?.state == .known(.running), scope.chats.online,
              workspaces.sessions(in: workspace)?.missed == false,
              !workspaces.hasSavedSessions(in: workspace), let states = workspaces.currentActivity(in: workspace),
              scope.chats.provesLive(id) else { return nil }
        return workspaces.chats(in: workspace).first { states[$0.id] == .working }?.name
    }

    /// An already open session can be reading or replacing this workspace's model list at the tap.
    func waitForNewChatOptions() async {
        while canStartChat, scope.chats.online, !Task.isCancelled,
              let read = workspaces.agentOptions(workspace), read.loading {
            await read.waitForLoad()
        }
    }

    var newChatMenu: ComposerAgentMenu? {
        let options = agentOptions
        let wanted = newDraft.choice ?? store.nextChatChoice ?? options?.choice(preferring: nil)
        return ComposerAgentMenu(options, wanted: wanted, savedAgent: nil,
                                 couldntLoad: workspaces.agentOptions(workspace)?.failed == true)
    }
}

struct NewChatPage: View {
    let model: SessionModel
    @State private var focused = false
    @State private var voice = VoiceInput(givesUpAfter: .seconds(10))
    @State private var opened = false
    @State private var retryHistory = UUID()
    @State private var historyFailed = false
    @State private var screen = UUID()
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    private var draft: NewChatDraft { model.newDraft }
    private var menu: ComposerAgentMenu? { model.newChatMenu }

    private var ready: Bool {
        guard draft.ready(in: model),
              let pick = menu?.now, SendOptions(pick) != nil else { return false }
        return model.agentOptions?.missing(agent: pick.agent, model: pick.model) == nil
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 8) {
                if model.canStartChat {
                    notice
                    if opened {
                        if voice.active {
                            ScrollView {
                                ComposerInlineDictation(voice: voice, text: draft.text, selection: draft.selection,
                                                        tiles: tiles, cancel: voice.cancel, finish: finish)
                            }
                            .defaultScrollAnchor(.bottom)
                            .scrollBounceBehavior(.basedOnSize)
                        } else {
                            field.disabled(draft.sending)
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .background(ZerosColor.canvas.ignoresSafeArea())
            .navigationTitle("New chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { close() }
                        .dynamicTypeSize(.large)
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier("close-new-chat")
                        .disabled(draft.sending)
                }
                ToolbarItem(placement: .principal) {
                    Text("New chat").font(.system(size: 17, weight: .semibold))
                        .dynamicTypeSize(.large).accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("new-chat-title")
                }
            }
        }
        .tint(ZerosColor.ink)
        #if DEBUG
        .overlay(alignment: .topTrailing) { NewChatFixture(model: model) }
        #endif
        .task {
            await model.restoreNewChat()
            begin()
        }
        .task(id: retryHistory) {
            guard opened, let context = draft.context, context.history != nil else { return }
            historyFailed = false
            await model.earlierContext(context)
            if !Task.isCancelled, draft.context == context { historyFailed = true }
        }
        .onChange(of: model.scope.chats.online) { retryHistory = UUID() }
        .task(id: model.scope.chats.online) { await draft.readStopCount(model) }
        .onChange(of: model.canStartChat, initial: true) {
            if !model.canStartChat { voice.cancel(); close() }
        }
        .onChange(of: menu?.now) { if opened { draft.seed(menu?.now) } }
        .onChange(of: voice.active) { if !voice.active, draft.editor == screen { focused = true } }
        .onDisappear {
            finish()
            if draft.editor == screen { draft.editor = nil }
        }
    }

    private func begin() {
        guard !Task.isCancelled, draft.loaded, draft.valid, model.canStartChat, model.showsNewChat else { return }
        draft.editor = screen
        guard !opened else { return }
        draft.seed(menu?.now)
        if let context = model.newContext {
            draft.context = context
        }
        opened = true
        retryHistory = UUID()
        focused = true
    }

    private func close() {
        finish()
        focused = false
        if !draft.hasDraft, !voice.active { draft.context = nil }
        model.showsNewChat = false
        model.newContext = nil
    }

    @ViewBuilder private var notice: some View {
        Group {
            if draft.tooLarge {
                Text("This message is too long to send.")
            } else if draft.problem {
                Button("Couldn’t save draft. Try again") {
                    if draft.loaded { draft.retry() } else { Task { await model.restoreNewChat(); begin() } }
                }.frame(minHeight: 44)
            } else if historyFailed, draft.context?.history != nil {
                Button("Couldn’t load earlier messages. Try again") { retryHistory = UUID() }.frame(minHeight: 44)
            } else if let problem = voice.problem {
                VoiceProblemNotice(problem: problem) { voice.dismissProblem() }
            } else if let options = model.agentOptions, options.offeredAgents.isEmpty {
                Text("No agent is set up. Add one in Zeros on your Mac.")
            } else if let options = model.agentOptions, let menu,
                      options.missing(agent: menu.now.agent, model: menu.now.model) != nil {
                Text("\(menu.agentName) isn’t set up for \(model.scope.organization()?.name ?? "").")
            } else if model.workspaces.agentOptions(model.workspace)?.failed == true {
                Button("Couldn’t load models. Try again") { choose(.retry) }.frame(minHeight: 44)
            } else if phase == .active, let name = model.workingChatName {
                Text("“\(name)” works in the same files.").lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .accessibilityIdentifier("new-chat-working")
            }
        }
        .font(.subheadline).multilineTextAlignment(.center).foregroundStyle(ZerosColor.secondary)
    }

    private var field: some View {
        let draft = self.draft
        let generation = draft.generation
        let words = Binding { draft.text } set: { value in
            if generation == draft.generation, !draft.sending, draft.valid, draft.editor == screen, model.showsNewChat { draft.text = value }
        }
        let selection = Binding { draft.selection } set: { value in
            if generation == draft.generation, draft.editor == screen, model.showsNewChat { draft.selection = value }
        }
        return NewSessionField(text: words, selection: selection, focused: $focused,
                               busy: false, ready: ready, dictate: dictate, send: send, paste: draft.pasteFiles,
                               canHold: false, hold: {}) {
            if let menu {
                HStack(spacing: 11) {
                    Image("lucide-sliders-horizontal").font(.system(size: 20)).rotationEffect(.degrees(90))
                    Text(verbatim: menu.name).font(.body).lineLimit(1)
                        .minimumScaleFactor(typeSize.isAccessibilitySize ? 0.5 : 1)
                }
                .foregroundStyle(ZerosColor.secondary)
                .padding(.horizontal, 4).frame(minHeight: 44).contentShape(.rect)
                .accessibilityHidden(true)
                .overlay { ModelMenuButton(menu: menu, openings: 0, choose: choose) }
            }
        } add: {
            AttachmentAddMenu(composer: draft, plain: true)
        } tiles: {
            tiles
        }
        .onChange(of: draft.text) { if !draft.attachments.isEmpty { draft.refit() } }
    }

    @ViewBuilder private var tiles: some View {
        if let context = draft.context {
            NewChatTile(context: context) { draft.context = nil }
        }
        if !draft.attachments.isEmpty { AttachmentStrip(store: draft, session: true) }
    }

    private func choose(_ action: ComposerAgentMenu.Choice) {
        guard model.showsNewChat, draft.editor == screen, model.canStartChat, let menu else { return }
        if action == .retry {
            Task { await model.workspaces.loadAgentOptions(model.workspace, again: true) }
        } else {
            let pick = menu.pick(action)
            draft.remember(model.agentOptions?.requested(pick, keeping: nil) ?? pick)
        }
    }

    private func dictate() {
        focused = false
        Task {
            guard model.showsNewChat, draft.editor == screen, model.canStartChat else { return }
            await voice.start()
        }
    }

    private func finish() {
        guard let finishing = voice.leave() else { return }
        let draft = draft
        let generation = draft.generation, text = draft.text, selection = draft.selection
        Task {
            let words = await finishing.value
            guard model.canStartChat, draft.valid, draft.generation == generation, !draft.sending else { return }
            guard !words.isEmpty else {
                if !model.showsNewChat, !draft.hasDraft { draft.context = nil }
                return
            }
            let unchanged = draft.text == text && draft.editor == screen
            let range = unchanged ? selection : NSRange(location: draft.text.string.utf16.count, length: 0)
            let edit = ComposerSpeech(words, in: draft.text, at: range).edit
            draft.text = edit.text
            if unchanged { draft.selection = NSRange(location: edit.cursor, length: 0) }
            draft.refit()
        }
    }

    private func send() {
        guard ready, draft.editor == screen, let pick = menu?.now else { return }
        Task {
            guard model.showsNewChat, draft.editor == screen, let key = await draft.send(from: model, using: pick),
                  model.showsNewChat, draft.editor == screen, model.canStartChat else { return }
            model.scope.chats.existing(key)?.openingAfterSend = true
            ComposerPasteOffer.shared.sentFromWorkspace()
            close()
            model.open(chat: key)
        }
    }
}

private struct NewChatTile: View {
    let context: NewChatContext
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image("lucide-message-square").foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
            VStack(alignment: .leading) {
                Text(verbatim: context.title).font(.subheadline).lineLimit(1)
                if context.throughAnswer { Text("Up to this answer").font(.footnote).foregroundStyle(ZerosColor.secondary) }
            }
            Button(action: remove) {
                Image("lucide-x").frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Remove").accessibilityIdentifier("new-chat-context-remove")
        }
        .padding(.leading, 14).padding(.vertical, 6)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 16))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12).padding(.top, 12)
    }
}

struct NewChatDraftRow: View {
    let model: SessionModel

    var body: some View {
        let draft = model.newDraft
        Button { model.composeChat() } label: {
            ChatDraftLabel(words: draft.preview)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: draft.preview + ", " + String(localized: "Draft")))
        .accessibilityIdentifier("new-chat-draft")
        .swipeActions {
            Button(role: .destructive) { draft.discard() } label: { Label("Delete", systemImage: "trash") }
        }
    }
}

/// Older chat drafts can own uploads or edits. Only opening that pencil resumes their original composer.
struct EarlierChatDraftRow: View {
    let model: SessionModel
    let earlier: ChatCacheKey

    var body: some View {
        if model.workspaces.hasDraft(earlier), model.workspaces.session(earlier) == nil,
           !model.workspaces.waitingChats(in: model.workspace).contains(earlier.chatID) {
            Button {
                guard model.canStartChat, earlier.workspace == model.workspace else { return }
                model.workspaces.resumeOpening(earlier)
                guard model.scope.authorizes(.chat(earlier)) else { return }
                model.sheet = nil
                model.open(chat: earlier)
            } label: {
                ChatDraftLabel(words: String(localized: "Draft"))
            }
            .buttonStyle(.plain)
        }
    }
}

private struct ChatDraftLabel: View {
    let words: String

    var body: some View {
        SessionChatRowLabel(draft: true) { EmptyView() } content: {
            Text(verbatim: words).font(.body).foregroundStyle(ZerosColor.ink).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minHeight: 46).contentShape(.rect)
    }
}
