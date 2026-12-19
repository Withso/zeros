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
            if row.archivedAt != nil {
                QuietBar(text: "Archived", image: "lucide-archive")
            } else if !row.access(for: key.account.accountID).allowsExecution {
                QuietBar(text: "View only", image: "lucide-eye")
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
                        Label("Couldn’t save the message on this iPhone. Try again.", systemImage: "exclamationmark.triangle")
                            .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18)
                    }
                    if tooLarge {
                        Label("The message is too large. It can carry up to 8 MB and 100 photos or files. Remove some and try again.", systemImage: "exclamationmark.triangle")
                            .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18)
                    }
                    if let agentNotice {
                        HStack {
                            Label(agentNotice, systemImage: "sparkle")
                                .font(.footnote).fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 8)
                            Button("Check again") { Task { await workspaces.loadAgentOptions(key, again: true) } }
                                .frame(minHeight: 44).accessibilityIdentifier("check-agents")
                        }
                        .padding(.horizontal, 18)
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
                .padding(.horizontal, 12).padding(.bottom, 8)
                .animation(.snappy(duration: 0.25), value: sender.card(inChat: inChat))
                .animation(.snappy(duration: 0.2), value: voice.active)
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

    @ViewBuilder private var stopNotice: some View {
        switch sender.stop {
        case .unconfirmed:
            HStack {
                Label("Couldn’t confirm the stop", systemImage: "exclamationmark.triangle").font(.footnote)
                Spacer()
                Button("Check") { Task { await sender.checkStop() } }
                    .frame(minHeight: 44).accessibilityIdentifier("check-stop")
            }
            .padding(.horizontal, 18)
        case .failed:
            Label("Couldn’t stop. Check your connection and try again.", systemImage: "exclamationmark.triangle")
                .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18)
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

    /// As on the boards: a card that waits on you names what to write, a running turn queues what you write, and
    /// messages still on their way take the next one after them.
    private var placeholder: LocalizedStringKey {
        switch waitingOn {
        case .reply: return "Reply to the agent…"
        case .plan: return "Change the plan…"
        case nil: break
        }
        if sender.busy { return "Queue a message…" }
        // Paused after Stop the board reads "Follow up…": what you write joins the queue and resumes it, as on the Mac.
        if !sender.queue.entries.isEmpty, !sender.queue.pausedAfterStop { return "Add to queue…" }
        return "Follow up…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !store.attachments.isEmpty { AttachmentStrip(store: store) }
            // One field in one place, so focus survives the switch. Writing gives the text the full width, with +, the
            // agent and Send on the row below, as on the board.
            let writing = agentChoice != nil && (focused || hasContent)
            HStack(alignment: .bottom, spacing: 0) {
                if !writing { AttachmentAddMenu(composer: store).padding(.leading, 4).padding(.bottom, 2) }
                field.padding(.vertical, writing ? 0 : 12).padding(.leading, writing ? 14 : 0).padding(.top, writing ? 12 : 0)
                if !writing { trailing.padding(6) }
            }
            if writing, let agentChoice {
                HStack(spacing: 0) {
                    AttachmentAddMenu(composer: store).padding(.leading, 4)
                    agentChip(agentChoice.options, agentChoice.choice)
                    Spacer(minLength: 0)
                    trailing.padding(6)
                }
            }
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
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
            .accessibilityIdentifier("composer")
    }

    private func agentChip(_ options: CloudAgentOptions, _ choice: AgentChoice) -> some View {
        let model = options.model(choice)?.label ?? choice.model
        return Button { choosingAgent = true } label: {
            HStack(spacing: 5) {
                Image("lucide-sparkle").font(.footnote).foregroundStyle(Color("orange-text"))
                Text(model).font(.subheadline).foregroundStyle(ZerosColor.secondary).fixedSize()
                Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
            }
            .padding(.horizontal, 10).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Agent and model, \(model)"))
        .accessibilityIdentifier("agent-chip")
    }

    private var mic: some View {
        Button(action: dictate) {
            Image("lucide-mic").font(.body.weight(.medium)).foregroundStyle(ZerosColor.ink)
                .accessibilityHidden(true)
                .frame(width: 32, height: 32)
        }
        .buttonStyle(.glass).buttonBorderShape(.circle)
        .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
    }

    @ViewBuilder private var trailing: some View {
        if hasContent {
            HStack(spacing: 6) {
                mic
                Button(action: send) {
                    Image(systemName: "arrow.up").font(.body.weight(.semibold)).frame(width: 32, height: 32)
                }
                .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
                .disabled(sender.submitting || !canSend || !store.attachments.allSatisfy(\.canSend))
                .accessibilityLabel("Send").accessibilityIdentifier("send")
            }
        } else if sender.stop == .stopping {
            ProgressView().frame(width: 44, height: 44).accessibilityLabel("Stopping")
        } else if sender.canStop {
            Button { Task { await sender.stopTurn() } } label: {
                Image(systemName: "stop.fill").font(.footnote).frame(width: 32, height: 32)
            }
            .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
            .accessibilityLabel("Stop").accessibilityHint("Stops the running turn; queued messages wait.")
            .accessibilityIdentifier("stop")
        } else {
            mic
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

    private var stacked: Bool { QueueCardRow.stacks(typeSize) }

    var body: some View {
        VStack(spacing: 0) {
            let top = QueueCardRow.layout(stacked)
            top {
                Button { withAnimation(.snappy) { expanded.toggle() } } label: { header }
                    .buttonStyle(.plain)
                    .accessibilityHint(expanded ? "Hides queued messages" : "Shows queued messages")
                    .accessibilityIdentifier("queue-card")
                action.padding(stacked ? .leading : .trailing, 14).padding(.bottom, stacked ? 10 : 0)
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
                .frame(height: min(CGFloat(sender.queue.entries.count) * 56, 224))
            }
        }
        // A solid surface, not glass: glass makes the footnote text vibrant and it fails the contrast audit.
        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Queued messages")
    }

    /// One line, as on the Send board, so the chat keeps its room. Neither part is held to one line: at larger text
    /// each wraps in its place, since a line limit fails the Dynamic Type and clipped-text audits. At accessibility
    /// sizes they stack instead.
    private var header: some View {
        HStack(spacing: 8) {
            lead.foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
            let words = QueueCardRow.words(stacked)
            words {
                Text(title).font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                subtitle.font(.footnote).foregroundStyle(ZerosColor.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Image(systemName: expanded ? "chevron.down" : "chevron.up").imageScale(.small).accessibilityHidden(true)
        }
        .padding(.leading, 14).padding(.trailing, stacked ? 14 : 0).padding(.vertical, stacked ? 10 : 0)
        .frame(minHeight: 48).contentShape(.rect)
    }

    @ViewBuilder private var lead: some View {
        switch status {
        case .starting: ProgressView().controlSize(.small)
        case .queued: Image("lucide-clock-4")
        case .offline: Image(systemName: "wifi.slash")
        case .pausedAfterStop: Image("lucide-circle-pause")
        case .notSent: Image(systemName: "exclamationmark.circle").foregroundStyle(.red)
        case .unconfirmed: Image(systemName: "exclamationmark.circle").foregroundStyle(.yellow)
        }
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

    @ViewBuilder private var action: some View {
        switch status {
        case .pausedAfterStop:
            // A quiet glass button, as the Send board and control map draw the card's action.
            Button("Resume") { Task { await sender.resume() } }
                .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44).accessibilityIdentifier("resume-queue")
        case .notSent:
            if let failed = sender.queue.entries.first(where: { $0.state == .notSent }) {
                switch Self.recovery(failed.reason, canChooseAgent: canChooseAgent) {
                case .retry:
                    Button("Retry") { Task { await sender.retry(failed.id) } }
                        .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44).accessibilityIdentifier("retry-send")
                // Without access nothing can send it: what you wrote can still be copied.
                case .copyText:
                    Button("Copy text") {
                        // Kept on this iPhone, as the chat's own copy does.
                        UIPasteboard.general.setItems([["public.utf8-plain-text": failed.text]], options: [.localOnly: true])
                    }
                        .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44).accessibilityIdentifier("copy-unsent")
                // The message carries its agent: it comes back to the composer to go with the one you choose.
                case .chooseAgent:
                    Button("Choose agent") {
                        // Only once the message is back in the composer: the agent you pick goes with what you send.
                        Task { if await editEntry(failed.id) { chooseAgent() } }
                    }
                    .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44).accessibilityIdentifier("choose-agent")
                case nil:
                    EmptyView()
                }
            }
        case .unconfirmed:
            Button("Check") { Task { await sender.check() } }
                .buttonStyle(.glass).tint(ZerosColor.ink).frame(minHeight: 44).disabled(sender.checking).accessibilityIdentifier("check-send")
        case .queued, .starting, .offline:
            EmptyView()
        }
    }

    private func row(_ entry: QueuedSend) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                if !entry.text.isEmpty { Text(entry.text).font(.subheadline) }
                if !entry.attachments.isEmpty {
                    Label(entry.attachments.formatted(.list(type: .and)), systemImage: "photo").font(.footnote)
                }
            }
            // The row opens a context menu, so its text is a touch target: one element, at least 44 pt tall.
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
            .accessibilityElement(children: .combine)
            if entry.state == .waiting && !entry.steer {
                Button { Task { await sender.sendNow(entry.id) } } label: {
                    Image("lucide-circle-arrow-up").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Send now")
                .accessibilityIdentifier("send-now-" + entry.id)
            }
            if entry.editable {
                Button { Task { await editEntry(entry.id) } } label: {
                    Image("lucide-pencil").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Edit")
                Button { Task { _ = await sender.remove(entry.id) } } label: {
                    Image("lucide-trash-2").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).foregroundStyle(ZerosColor.secondary).accessibilityLabel("Delete")
            }
        }
        .listRowBackground(Color.clear)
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

/// The agent's mark in a quiet tile, coloured as the Mac colours each agent.
struct AgentTile: View {
    let agent: String
    @ScaledMetric(relativeTo: .body) private var side = 28.0

    var body: some View {
        // At footnote size the glyph's thin strokes blur below the contrast audit's bar.
        Image("lucide-sparkle")
            .font(.callout)
            .foregroundStyle(tone)
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(0.06), in: .rect(cornerRadius: 7))
            .accessibilityHidden(true)
    }

    private var tone: Color {
        switch agent {
        case "claude": Color("orange-text")
        case "codex": Color("green-text")
        // Ink: a thin glyph in secondary fails the contrast audit; the name beside it carries the dimming.
        default: ZerosColor.ink
        }
    }
}

/// Agent, model, effort and mode in one short sheet. Only what the workspace offers can be picked; an agent the
/// organization hasn't set up for this workspace is listed but can't be chosen.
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
                        row(saved.name, selected: true, id: "agent-\(saved.id)", agent: saved.id) {}
                    } else {
                        ForEach(options.offeredAgents, id: \.id) { agent in
                            row(agent.name, selected: agent.id == choice.agent, id: "agent-\(agent.id)", agent: agent.id) {
                                choose(AgentChoice(agent: agent.id, model: "", permissionMode: choice.permissionMode))
                            }
                        }
                        // Listed but dimmed, with why under the name, as on the board.
                        ForEach(options.unofferedAgents, id: \.id) { agent in
                            HStack(spacing: 12) {
                                AgentTile(agent: agent.id)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.name).foregroundStyle(ZerosColor.secondary)
                                    Text("Not set up").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .listRowBackground(ZerosColor.canvas)
                        }
                    }
                } header: {
                    sectionTitle("Agent")
                } footer: {
                    if savedAgent != nil { Text("A session keeps the agent it started with.").foregroundStyle(.primary) }
                }
                if let agent = options.agent(choice.agent) {
                    Section {
                        ForEach(agent.models, id: \.id) { model in
                            row(model.label, selected: model.id == choice.model, id: "model-\(model.id)") {
                                choose(AgentChoice(agent: choice.agent, model: model.id, effort: choice.effort,
                                                   permissionMode: choice.permissionMode))
                            }
                        }
                    } header: { sectionTitle("Model") }
                }
                if let model = options.model(choice), !model.effortLevels.isEmpty {
                    Section {
                        ForEach(model.effortLevels, id: \.self) { level in
                            row(Self.effortLabel(level), selected: level == choice.effort, id: "effort-\(level)") {
                                var next = choice
                                next.effort = level
                                choose(next)
                            }
                        }
                    } header: { sectionTitle("Effort") }
                }
                if options.permissionModes.count > 1 {
                    Section {
                        ForEach(options.permissionModes, id: \.id) { mode in
                            row(mode.label, selected: mode.id == choice.permissionMode, id: "mode-\(mode.id)") {
                                var next = choice
                                next.permissionMode = mode.id
                                choose(next)
                            }
                        }
                    } header: { sectionTitle("Mode") }
                }
            }
            .accessibilityIdentifier("agent-sheet")
            .pickerSheet("Agent") { dismiss() }
        }
        .presentationDetents([.large])
        // A refresh while the sheet is open can retire the model shown; show what the next message will use.
        .onChange(of: options) { _, latest in
            if let next = latest.choice(preferring: choice, keepingAgent: savedAgent), next != choice { choice = next }
        }
    }

    private func sectionTitle(_ title: LocalizedStringKey) -> some View { PickerHeader(title: title) }

    private func choose(_ preferred: AgentChoice) {
        guard let next = options.choice(preferring: preferred, keepingAgent: savedAgent) else { return }
        choice = next
        pick(next)
    }

    private func row(_ title: String, selected: Bool, id: String, agent: String? = nil,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                if let agent { AgentTile(agent: agent) }
                Text(title).foregroundStyle(ZerosColor.ink)
                Spacer()
                PickerCheck(selected: selected)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(id)
        .listRowBackground(ZerosColor.canvas)
    }

    static func effortLabel(_ level: String) -> String {
        switch level {
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Extra high")
        case "max": String(localized: "Max")
        default: level.prefix(1).uppercased() + level.dropFirst()
        }
    }
}
