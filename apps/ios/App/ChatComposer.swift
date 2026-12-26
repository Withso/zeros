import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import ZerosCore

/// A card in the chat that waits on you: a live question or approval, or a set-aside plan.
enum ComposerWaitingOn {
    case reply, plan
}

/// The bottom of a chat: the queue card, a Stop notice when one is needed, and the composer. A chat you can only read
/// shows one quiet line instead.
struct ChatComposerArea: View {
    let store: ChatStore
    let workspaces: WorkspaceStore
    var waitingOn: ComposerWaitingOn? = nil
    /// The screen's bottom inset, read on the screen itself.
    let safeBottom: CGFloat
    /// Dictation is on: the screen gives the live words the room above the composer.
    @Binding var dictating: Bool
    @State private var sendFailed = false
    @State private var tooLarge = false
    @State private var voice = VoiceInput()
    /// The agent and model sheet, which the queue card opens too when a message's agent is no longer set up.
    @State private var choosingAgent = false
    @Environment(\.scenePhase) private var scenePhase

    private var key: ChatCacheKey.Workspace { store.key.workspace }
    private var sender: ChatSender { store.sender }
    private var agentOptions: AgentOptionsRead? { workspaces.agentOptions(key)?.value }
    /// The workspace answered with no agent this app can send with.
    private var noAgent: Bool { store.sendOptions(agentOptions) == nil }
    /// A new session can take another agent only from the workspace's own list: without it the agent sheet has
    /// nothing to offer, and Retry stays the way on.
    private var canChooseAgent: Bool {
        guard store.savedAgent == nil, case .options(let options) = agentOptions else { return false }
        return options.choice(preferring: store.picked ?? store.lastRun, keepingAgent: nil) != nil
    }
    /// The list couldn't be read and nothing is known yet. Sending continues the chat's own agent meanwhile.
    private var optionsFailed: Bool {
        guard let read = workspaces.agentOptions(key) else { return false }
        return read.failed && read.value == nil
    }

    private var agentNotice: LocalizedStringKey? {
        if noAgent {
            return store.savedAgent == nil ? "No agent set up. Connect one in Zeros on your Mac."
                : "This session’s agent isn’t set up for this workspace. Connect it in Zeros on your Mac."
        }
        return optionsFailed ? "Couldn’t load the agents this workspace offers." : nil
    }

    /// What VoiceOver says when the card changes: "Queued.", "Not sent.", "Stopped. 2 messages paused."
    static func announcement(from old: SendCardStatus?, to new: SendCardStatus?) -> String? {
        switch new {
        case .queued(let count):
            if case .queued(let before) = old, before >= count { return nil }
            return String(localized: "Queued.")
        case .notSent:
            if case .notSent = old { return nil }
            return String(localized: "Not sent.")
        case .pausedAfterStop(let count):
            if case .pausedAfterStop = old { return nil }
            return count == 1 ? String(localized: "Stopped. 1 message paused.")
                : String(localized: "Stopped. \(count) messages paused.")
        default:
            return nil
        }
    }

    var body: some View {
        if case .unavailableInThisVersion = workspaces.detail(key)?.value {
            EmptyView()
        } else if let row = workspaces.document(key) {
            // Where the composer would be, as on the Send board.
            if row.archivedAt != nil {
                QuietBar(text: "Archived", image: "lucide-archive").padding(.bottom, BottomGap.of(safeBottom))
            } else if !row.access(for: key.account.accountID).allowsExecution {
                QuietBar(text: "View only", image: "lucide-eye").padding(.bottom, BottomGap.of(safeBottom))
            } else {
                VStack(spacing: 8) {
                    if let status = sender.card(inChat: inChat) {
                        QueueCard(sender: sender, status: status, chooseAgent: { choosingAgent = true },
                                  canChooseAgent: canChooseAgent) { text, attachments in
                            if !text.isEmpty { store.draft = store.draft.isEmpty ? text : text + "\n\n" + store.draft }
                            store.restore(attachments)
                        }
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                    }
                    stopNotice
                    if sendFailed {
                        QuietLine(text: Text("Couldn’t save the message on this iPhone. Try again."),
                                  image: "lucide-circle-alert", tone: Color("red-text"))
                    }
                    if tooLarge {
                        QuietLine(text: Text("The message is too large. It can carry up to 8 MB and 100 photos or files. Remove some and try again."),
                                  image: "lucide-triangle-alert", tone: Color("yellow-text"))
                    }
                    if let agentNotice {
                        QuietLine(text: Text(agentNotice), image: "lucide-sparkle", actionTitle: "Check again",
                                  actionID: "check-agents") {
                            Task { await workspaces.loadAgentOptions(key, again: true) }
                        }
                    }
                    if let problem = voice.problem {
                        VoiceProblemNotice(problem: problem) { voice.dismissProblem() }
                    }
                    if voice.active {
                        VoiceBar(voice: voice, send: sendSpoken)
                            .transition(.opacity)
                    } else {
                        ChatComposer(store: store, agentOptions: agentOptions, canSend: !noAgent, waitingOn: waitingOn,
                                     choosingAgent: $choosingAgent, send: send,
                                     dictate: { Task { await voice.start() } }) {
                            await workspaces.loadAgentOptions(key, again: true)
                        }
                    }
                }
                // As on the boards: the composer 14pt from the screen's sides and 25pt from its bottom edge.
                .padding(.horizontal, 14).padding(.bottom, BottomGap.of(safeBottom))
                .animation(.snappy(duration: 0.25), value: sender.card(inChat: inChat))
                .animation(.snappy(duration: 0.2), value: voice.active)
                .onChange(of: voice.active, initial: true) { _, active in dictating = active }
                // Said once, without moving focus, as on the Accessibility board.
                .onChange(of: sender.card(inChat: inChat)) { old, new in
                    if let words = Self.announcement(from: old, to: new) { AccessibilityNotification.Announcement(words).post() }
                }
                // Words spoken before leaving the chat or the app are kept in the draft, never sent.
                .onChange(of: scenePhase) { _, phase in if phase != .active { keepSpoken() } }
                .onChange(of: store.key) { voice.cancel() }
                .onDisappear { keepSpoken() }
                .task(id: store.key) {
                    #if DEBUG
                    if ProcessInfo.processInfo.arguments.contains("-fixture-attachments"), store.attachments.isEmpty {
                        store.addFixtureAttachments()
                    }
                    #endif
                    async let options: Void = workspaces.loadAgentOptions(key)
                    await sender.load()
                    await options
                }
            }
        }
    }

    private var inChat: Bool {
        guard let id = sender.queue.delivered?.id else { return false }
        return store.transcript.value?.read.snapshot?.rows.values.contains { $0.msgId == id } ?? false
    }

    /// As on the Send board: one quiet line, with Check where the app can find out.
    @ViewBuilder private var stopNotice: some View {
        switch sender.stop {
        case .unconfirmed:
            QuietLine(text: Text("Couldn’t confirm the stop."), image: "lucide-circle-alert", tone: Color("yellow-text"),
                      actionTitle: "Check", actionID: "check-stop") { Task { await sender.checkStop() } }
        case .failed:
            QuietLine(text: Text("Couldn’t stop. Check your connection and try again."), image: "lucide-circle-alert",
                      tone: Color("red-text"))
        case .idle, .stopping:
            EmptyView()
        }
    }

    /// The tick: the words join anything already typed and go as one message; with nothing to send with, or once
    /// the chat was left while they settled, they stay in the draft.
    private func sendSpoken(_ words: String) {
        guard !words.isEmpty else { return }
        store.draft = VoiceText.join(store.draft, words)
        if !noAgent, !voice.leftWhileFinishing { send() }
    }

    private func keepSpoken() {
        guard let leaving = voice.leave() else { return }
        let store = store
        Task {
            let words = await leaving.value
            if !words.isEmpty { store.draft = VoiceText.join(store.draft, words) }
        }
    }

    private func send() {
        let text = store.draft
        let drafted = store.attachments
        guard let options = store.sendOptions(agentOptions), drafted.allSatisfy(\.canSend) else { return }
        sendFailed = false
        tooLarge = false
        Task {
            do {
                try await sender.send(text, attachments: drafted.compactMap(\.ready), options: options)
                if store.draft == text { store.draft = "" }
                // One that didn't fit stays for the next message; the rest went with this one or can't go at all.
                let done = Set(drafted.filter { if case .wontFit = $0.state { false } else { true } }.map(\.id))
                store.attachments.removeAll { done.contains($0.id) }
                store.refit()
            } catch SendError.empty, SendError.inProgress {
            } catch SendError.tooLarge {
                tooLarge = true
            } catch {
                sendFailed = true
            }
        }
    }
}

private struct ChatComposer: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Bindable var store: ChatStore
    let agentOptions: AgentOptionsRead?
    let canSend: Bool
    let waitingOn: ComposerWaitingOn?
    @Binding var choosingAgent: Bool
    let send: () -> Void
    let dictate: () -> Void
    let refreshAgents: () async -> Void
    @FocusState private var focused: Bool

    /// The workspace's options and what the next message runs with; nil while unknown or on an older server.
    private var agentChoice: (options: CloudAgentOptions, choice: AgentChoice)? {
        guard case .options(let options) = agentOptions,
              let choice = options.choice(preferring: store.picked ?? store.lastRun, keepingAgent: store.savedAgent)
        else { return nil }
        return (options, choice)
    }

    private var sender: ChatSender { store.sender }
    private var hasText: Bool { !store.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// Something to send: text, or a photo or file that is ready.
    private var hasContent: Bool { hasText || store.attachments.contains { $0.ready != nil } }
    /// One field in one place, so focus survives the switch. Writing gives the text the full width, with +, the agent
    /// and Send on the row below, as on the board.
    private var writing: Bool { agentChoice != nil && (focused || hasContent) }

    /// As on the boards: a card that waits on you names what to write, a running turn queues what you write, and
    /// messages still on their way take the next one after them.
    private var placeholder: LocalizedStringKey {
        switch waitingOn {
        case .reply: return "Reply to the agent…"
        case .plan: return "Change the plan…"
        case nil: break
        }
        if sender.stop == .stopping { return "Stopping…" }
        // A turn you can stop takes what you write next into the queue.
        if sender.canStop { return "Queue a message…" }
        // Paused after Stop the board reads "Follow up…": what you write joins the queue and resumes it, as on the Mac.
        if !sender.queue.entries.isEmpty, !sender.queue.pausedAfterStop { return "Add to queue…" }
        return "Follow up…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !store.attachments.isEmpty { AttachmentStrip(store: store) }
            // The board's 60pt pill: + and the mic in quiet discs. Writing, it grows into a card with the words on top.
            HStack(alignment: .bottom, spacing: 0) {
                if !writing { AttachmentAddMenu(composer: store).padding(.leading, 9).padding(.bottom, 8) }
                field.padding(.leading, writing ? 16 : 8).padding(.trailing, writing ? 16 : 0)
                    .padding(.top, writing ? 12 : 19).padding(.bottom, writing ? 0 : 19)
                if !writing { trailing(writing: false).padding(.trailing, 7).padding(.bottom, 8) }
            }
            if writing, let agentChoice {
                HStack(spacing: 0) {
                    AttachmentAddMenu(composer: store, side: 36)
                    agentChip(agentChoice.options, agentChoice.choice)
                    Spacer(minLength: 0)
                    trailing(writing: true)
                }
                .padding(.leading, 13).padding(.trailing, 8).padding(.top, 8).padding(.bottom, 8)
            }
        }
        .glassEffect(.regular, in: .rect(cornerRadius: writing ? 28 : 30))
        .onChange(of: store.draft) { if !store.attachments.isEmpty { store.refit() } }
        .sheet(isPresented: $choosingAgent) {
            if let agentChoice {
                AgentSheet(options: agentChoice.options, choice: agentChoice.choice, savedAgent: store.savedAgent) { store.picked = $0 }
                    .task { await refreshAgents() }
            }
        }
        // A refresh can leave no agent to pick; close the sheet rather than leave it empty. One asked for after that, by
        // the queue card once its message is back in the composer, doesn't open at all.
        .onChange(of: agentChoice == nil) { _, gone in if gone { choosingAgent = false } }
        .onChange(of: choosingAgent) { _, open in if open, agentChoice == nil { choosingAgent = false } }
    }

    private var field: some View {
        TextField(placeholder, text: $store.draft, axis: .vertical)
            .lineLimit(1...8)
            .focused($focused)
            // Made again for each text size: a field that has grown with one keeps that height with a smaller one.
            .id(typeSize)
            .accessibilityIdentifier("composer")
    }

    /// The model alone, as on the Chat board ("Opus 5.5"): a chat keeps the agent it started with.
    private func agentChip(_ options: CloudAgentOptions, _ choice: AgentChoice) -> some View {
        let label = options.model(choice)?.label ?? AgentNames.model(id: choice.model)
        let model = AgentNames.model(label, agentName: options.agent(choice.agent)?.name ?? "")
        return Button { choosingAgent = true } label: {
            HStack(spacing: 6) {
                Image("lucide-sparkle").font(.caption).foregroundStyle(Color("orange-text"))
                Text(verbatim: model).font(.subheadline).foregroundStyle(ZerosColor.secondary).fixedSize()
                Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.quiet).accessibilityHidden(true)
            }
            .padding(.horizontal, 6).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Agent and model, \(model)"))
        .accessibilityIdentifier("agent-chip")
    }

    /// A quiet disc on the pill; on the writing card, a plain icon beside Send.
    private func mic(disc: Bool) -> some View {
        Button(action: dictate) {
            if disc {
                ComposerDisc(image: "lucide-mic")
            } else {
                Image("lucide-mic").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .frame(width: 44, height: 44).contentShape(.rect).accessibilityHidden(true)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
    }

    /// Send while there is something to send; otherwise Stop while a turn runs, as on the Send board, or the mic.
    @ViewBuilder private func trailing(writing: Bool) -> some View {
        if hasContent {
            let disabled = sender.submitting || !canSend || !store.attachments.allSatisfy(\.canSend)
            HStack(spacing: 0) {
                mic(disc: false)
                Button(action: send) { ComposerAction(kind: .send, side: writing ? 38 : 40) }
                    .buttonStyle(.plain)
                    .disabled(disabled).opacity(disabled ? 0.4 : 1)
                    .accessibilityLabel("Send").accessibilityIdentifier("send")
            }
        } else if sender.stop == .stopping {
            ComposerAction(kind: .stopping)
                .accessibilityElement().accessibilityLabel("Stopping")
        } else if sender.canStop {
            Button { Task { await sender.stopTurn() } } label: { ComposerAction(kind: .stop) }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop").accessibilityHint("Stops the running turn; queued messages wait.")
                .accessibilityIdentifier("stop")
        } else {
            mic(disc: !writing)
        }
    }
}

/// A queue card's top row, as on the Send board: the header, then the card's action, on one line, with the title and
/// subtitle side by side. At accessibility text sizes one line has no room for them (run 50426178028 recorded the
/// subtitle squeezed to a letter a line, spilling over the screen), so the title and subtitle stack and the action
/// moves under the header. The waiting session's card is drawn the same way.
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

/// One compact card above the composer, like the Mac's queued messages card. Tap to open; each row can be edited or
/// deleted while the server can't hold it.
private struct QueueCard: View {
    let sender: ChatSender
    let status: SendCardStatus
    /// Opens the agent and model sheet, for a message whose agent is no longer set up.
    let chooseAgent: () -> Void
    /// Another agent can be picked: a session that has run keeps its agent, so its message can only be sent again
    /// once that agent is set up.
    let canChooseAgent: Bool
    let edit: (String, [PromptAttachment]) -> Void
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight: CGFloat = 44

    private var stacked: Bool { QueueCardRow.stacks(typeSize) }

    var body: some View {
        VStack(spacing: 0) {
            let top = QueueCardRow.layout(stacked)
            top {
                Button(action: toggle) { header }
                    .buttonStyle(.plain)
                    .accessibilityHint(expanded ? "Hides queued messages" : "Shows queued messages")
                    .accessibilityIdentifier("queue-card")
                if hasAction {
                    // Accent text, as the board draws the card's action, then the chevron that opens the card.
                    HStack(spacing: 0) {
                        action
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
            // Drag the header down to close the opened card, as on the Send board. Only the header: a drag in the
            // list below scrolls it.
            .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
                guard expanded, drag.translation.height > 40, abs(drag.translation.width) < drag.translation.height else { return }
                withAnimation(.snappy) { expanded = false }
            })
            if expanded && !sender.queue.entries.isEmpty {
                List {
                    ForEach(sender.queue.entries) { entry in
                        row(entry)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .frame(height: min(CGFloat(sender.queue.entries.count) * rowHeight, 224))
            }
        }
        .queueCardSurface()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Queued messages")
    }

    private func toggle() {
        withAnimation(.snappy) { expanded.toggle() }
    }

    /// One line, as on the Send board, so the chat keeps its room. Neither part is held to one line: at larger text
    /// each wraps in its place, since a line limit fails the Dynamic Type and clipped-text audits. At accessibility
    /// sizes they stack instead.
    private var header: some View {
        HStack(spacing: QueueCardStyle.gap) {
            lead.frame(width: QueueCardStyle.icon).accessibilityHidden(true)
            let words = QueueCardRow.words(stacked)
            words {
                Text(title).boardFont(14, weight: .medium).foregroundStyle(ZerosColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                // Secondary, not the board's quieter grey: on the card the quieter grey fails the contrast audit.
                subtitle.boardFont(13).foregroundStyle(ZerosColor.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if !hasAction || stacked { QueueCardStyle.chevron(open: expanded) }
        }
        .padding(.leading, QueueCardStyle.lead).padding(.trailing, hasAction && !stacked ? 0 : 14)
        .padding(.vertical, stacked ? 10 : 0)
        .frame(minHeight: 44).contentShape(.rect)
    }

    /// The board's 13pt icons: quiet grey, with tone only where something needs you.
    @ViewBuilder private var lead: some View {
        switch status {
        case .starting: ProgressView().controlSize(.small).tint(ZerosColor.secondary)
        case .queued: icon("lucide-clock-4", ZerosColor.secondary)
        case .offline: icon("lucide-wifi-off", ZerosColor.secondary)
        case .pausedAfterStop: icon("lucide-circle-pause", ZerosColor.secondary)
        case .notSent: icon("lucide-circle-alert", Color("red-text"))
        case .unconfirmed: icon("lucide-circle-alert", Color("yellow-text"))
        }
    }

    private func icon(_ name: String, _ tone: Color) -> some View {
        Image(name).font(.footnote).foregroundStyle(tone)
    }

    private var title: LocalizedStringKey {
        switch status {
        case .queued(let count): "\(count) queued"
        case .starting: sender.queue.delivered?.workspaceState == .known(.running) ? "Waiting for agent" : "Starting workspace"
        case .offline: "Waiting for connection"
        case .pausedAfterStop: "Paused after Stop"
        case .notSent: "Not sent"
        case .unconfirmed: "Delivery unconfirmed"
        }
    }

    @ViewBuilder private var subtitle: some View {
        switch status {
        case .queued: Text("Sends when the agent finishes")
        case .starting(let since):
            TimelineView(.periodic(from: since, by: 1)) { context in
                Text(Duration.seconds(max(0, context.date.timeIntervalSince(since).rounded(.down))),
                     format: .time(pattern: .minuteSecond))
            }
        case .offline: Text("Sends when online")
        case .pausedAfterStop(let count): Text("\(count) queued")
        case .notSent: notSentReason
        case .unconfirmed: Text("Paused so nothing sends twice")
        }
    }

    /// The card has an action to show beside its words.
    private var hasAction: Bool {
        switch status {
        case .pausedAfterStop, .unconfirmed: true
        case .notSent:
            sender.queue.entries.first { $0.state == .notSent }
                .flatMap { Self.recovery($0.reason, canChooseAgent: canChooseAgent) } != nil
        case .queued, .starting, .offline: false
        }
    }

    @ViewBuilder private var action: some View {
        switch status {
        case .pausedAfterStop:
            QueueCardStyle.action("Resume", id: "resume-queue") { Task { await sender.resume() } }
        case .notSent:
            if let failed = sender.queue.entries.first(where: { $0.state == .notSent }) {
                switch Self.recovery(failed.reason, canChooseAgent: canChooseAgent) {
                case .retry:
                    QueueCardStyle.action("Retry", id: "retry-send") { Task { await sender.retry(failed.id) } }
                // Without access nothing can send it: what you wrote can still be copied.
                case .copyText:
                    QueueCardStyle.action("Copy text", id: "copy-unsent") {
                        // Kept on this iPhone, as the chat's own copy does.
                        UIPasteboard.general.setItems([["public.utf8-plain-text": failed.text]], options: [.localOnly: true])
                    }
                // The message carries its agent: it comes back to the composer to go with the one you choose.
                case .chooseAgent:
                    QueueCardStyle.action("Choose agent", id: "choose-agent") {
                        // Only once the message is back in the composer: the agent you pick goes with what you send.
                        Task { if await editEntry(failed.id) { chooseAgent() } }
                    }
                case nil:
                    EmptyView()
                }
            }
        case .unconfirmed:
            QueueCardStyle.action("Check", id: "check-send", disabled: sender.checking) { Task { await sender.check() } }
        case .queued, .starting, .offline:
            EmptyView()
        }
    }

    private func row(_ entry: QueuedSend) -> some View {
        QueueCardMessage(text: entry.text, attachments: entry.attachments) {
            if entry.state == .waiting && !entry.steer {
                QueueCardIcon(image: "lucide-circle-arrow-up", label: "Send now") { Task { await sender.sendNow(entry.id) } }
                    .accessibilityIdentifier("send-now-" + entry.id)
            }
            if entry.editable {
                QueueCardIcon(image: "lucide-pencil", label: "Edit") { Task { await editEntry(entry.id) } }
                QueueCardIcon(image: "lucide-trash-2", label: "Delete") { Task { _ = await sender.remove(entry.id) } }
            }
        }
        .swipeActions(edge: .trailing) {
            if entry.editable {
                Button("Delete", systemImage: "trash", role: .destructive) { Task { _ = await sender.remove(entry.id) } }
            }
        }
        .contextMenu {
            if entry.editable {
                Button("Edit", systemImage: "pencil") { Task { await editEntry(entry.id) } }
                if entry.state == .waiting {
                    if !entry.steer {
                        Button("Send now", systemImage: "arrow.up.circle") { Task { await sender.sendNow(entry.id) } }
                    }
                    Button("Move to top", systemImage: "arrow.up") { Task { await sender.moveToTop(entry.id) } }
                }
                Button("Delete", systemImage: "trash", role: .destructive) { Task { _ = await sender.remove(entry.id) } }
            }
        }
        .accessibilityIdentifier("queued-" + entry.id)
    }

    /// Puts a queued message back in the composer. False when it couldn't come off the queue, and stays there.
    @discardableResult private func editEntry(_ id: String) async -> Bool {
        guard let back = await sender.remove(id) else { return false }
        edit(back.text, back.attachments)
        return true
    }

    private enum Recovery { case retry, copyText, chooseAgent }

    /// The card's one action for a message that didn't send, as in the Send board's reason table.
    private static func recovery(_ reason: String?, canChooseAgent: Bool) -> Recovery? {
        switch reason {
        case "http_403", "http_404", "mismatched_owner": .copyText
        case "agent_credentials_unavailable": canChooseAgent ? .chooseAgent : .retry
        case "workspace_archived", "conversation_deleted", "payload_too_large": nil
        default: .retry
        }
    }

    @ViewBuilder private var notSentReason: some View {
        let failed = sender.queue.entries.first { $0.state == .notSent }
        if failed?.reason == "agent_credentials_unavailable", let agent = failed.flatMap(Self.agentName) {
            Text("\(agent) isn’t set up")
        } else {
            Text(Self.reason(failed?.reason))
        }
    }

    /// The agent the message was written for, by the name the Mac uses.
    private static func agentName(_ send: QueuedSend) -> String? {
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: send.body) else { return nil }
        switch request.agentId {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .cursor: return "Cursor"
        }
    }

    private static func reason(_ code: String?) -> LocalizedStringKey {
        switch code {
        case "not_received": "Workspace unreachable"
        case "workspace_archived": "The workspace is archived"
        case "conversation_deleted": "This session was deleted"
        case "workspace_unavailable": "Workspace didn’t start"
        case "prompt_outbox_full": "The workspace’s queue is full"
        case "payload_too_large": "The message is too large"
        case "http_403", "http_404", "mismatched_owner": "No access"
        case "agent_credentials_unavailable": "The agent isn’t set up"
        default: "Couldn’t send"
        }
    }
}

/// The agent's mark in a quiet 26pt tile, coloured as the Mac colours each agent, and grey for one not set up, as on
/// the board. Hidden from VoiceOver: the name beside it says which agent it is.
struct AgentTile: View {
    let agent: String
    var dimmed = false
    @ScaledMetric(relativeTo: .body) private var side = 26.0

    var body: some View {
        Image("lucide-sparkle")
            .font(.footnote)
            .foregroundStyle(tone)
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(0.07), in: .rect(cornerRadius: 8))
            .accessibilityHidden(true)
    }

    private var tone: Color {
        if dimmed { return ZerosColor.quiet }
        switch agent {
        case "claude": return Color("orange-text")
        case "codex": return Color("green-text")
        default: return ZerosColor.ink
        }
    }
}

/// Agent and model in one short sheet, as on the New workspace board. Only what the workspace offers can be picked; an
/// agent the organization hasn't set up for this workspace is listed but can't be chosen. Effort and mode aren't offered
/// here: a message keeps those of the chat's last run, and a new workspace starts with the workspace's defaults.
struct AgentSheet: View {
    let options: CloudAgentOptions
    @State var choice: AgentChoice
    /// The agent this chat started with. Another agent needs a new session.
    let savedAgent: String?
    let pick: (AgentChoice) -> Void
    @Environment(\.dismiss) private var dismiss

    init(options: CloudAgentOptions, choice: AgentChoice, savedAgent: String?, pick: @escaping (AgentChoice) -> Void) {
        self.options = options
        _choice = State(initialValue: choice)
        self.savedAgent = savedAgent
        self.pick = pick
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if let saved = options.agent(choice.agent), savedAgent != nil {
                        row(Self.name(saved), selected: true, id: "agent-\(saved.id)", agent: saved.id, last: true) {}
                    } else {
                        let unoffered = options.unofferedAgents
                        ForEach(options.offeredAgents, id: \.id) { agent in
                            row(Self.name(agent), selected: agent.id == choice.agent, id: "agent-\(agent.id)", agent: agent.id,
                                last: unoffered.isEmpty && agent.id == options.offeredAgents.last?.id) {
                                choose(AgentChoice(agent: agent.id, model: "", permissionMode: choice.permissionMode))
                            }
                        }
                        // Listed but dimmed, with why under the name, as on the board.
                        ForEach(unoffered, id: \.id) { agent in
                            HStack(spacing: 14) {
                                AgentTile(agent: agent.id, dimmed: true)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(Self.name(agent)).foregroundStyle(ZerosColor.secondary)
                                    Text("Not set up").boardFont(14).foregroundStyle(ZerosColor.quiet)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(minHeight: 40)
                            .boardRow(last: agent.id == unoffered.last?.id, vertical: 6)
                        }
                    }
                } header: {
                    BoardSectionTitle(title: "Agent", top: 4, bottom: 2)
                } footer: {
                    if savedAgent != nil {
                        Text("A session keeps the agent it started with.").font(.footnote).foregroundStyle(ZerosColor.secondary)
                            .padding(.horizontal, 20).padding(.top, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .listRowInsets(EdgeInsets())
                    }
                }
                if let agent = options.agent(choice.agent) {
                    Section {
                        ForEach(agent.models, id: \.id) { model in
                            // "Opus 5.5" beside the agent, as on the board.
                            row(AgentNames.model(model.label, agentName: agent.name), selected: model.id == choice.model,
                                id: "model-\(model.id)", last: model.id == agent.models.last?.id) {
                                choose(AgentChoice(agent: choice.agent, model: model.id, effort: choice.effort,
                                                   permissionMode: choice.permissionMode))
                            }
                        }
                    } header: { BoardSectionTitle(title: "Model", top: 16, bottom: 2) }
                }
            }
            .accessibilityIdentifier("agent-sheet")
            .pickerSheet("Agent") { dismiss() }
        }
        // One short sheet, as on the board; it still opens fully for a long list or large text.
        .presentationDetents([.fraction(0.7), .large])
        // A refresh while the sheet is open can retire the model shown; show what the next message will use.
        .onChange(of: options) { _, latest in
            if let next = latest.choice(preferring: choice, keepingAgent: savedAgent), next != choice { choice = next }
        }
    }

    /// The agent by its full name, as on the board: "Claude Code".
    private static func name(_ agent: CloudAgentOptions.Agent) -> String {
        AgentNames.product(agentID: agent.id, name: agent.name)
    }

    private func choose(_ preferred: AgentChoice) {
        guard let next = options.choice(preferring: preferred, keepingAgent: savedAgent) else { return }
        choice = next
        pick(next)
    }

    /// A 52pt row, as on the board: the agent's tile, the name and the tick, with a hairline between rows.
    private func row(_ title: String, selected: Bool, id: String, agent: String? = nil, last: Bool = false,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                if let agent { AgentTile(agent: agent) }
                Text(verbatim: title).foregroundStyle(ZerosColor.ink)
                Spacer()
                PickerCheck(selected: selected)
            }
            .frame(minHeight: 40)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(id)
        .boardRow(last: last, vertical: 6)
    }
}
