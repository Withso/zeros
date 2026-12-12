import SwiftUI
import ZerosCore

/// The bottom of a chat: the queue card, a Stop notice when one is needed, and the composer. A chat you can only read
/// shows one quiet line instead.
struct ChatComposerArea: View {
    let store: ChatStore
    let workspaces: WorkspaceStore
    @State private var sendFailed = false

    private var key: ChatCacheKey.Workspace { store.key.workspace }
    private var sender: ChatSender { store.sender }

    var body: some View {
        if case .unavailableInThisVersion = workspaces.detail(key)?.value {
            EmptyView()
        } else if let row = workspaces.document(key) {
            if row.archivedAt != nil {
                QuietBar(text: "Archived", systemImage: "archivebox")
            } else if !row.access(for: key.account.accountID).allowsExecution {
                QuietBar(text: "View only", systemImage: "eye")
            } else {
                VStack(spacing: 8) {
                    if let status = sender.card(inChat: inChat) {
                        QueueCard(sender: sender, status: status) { text in
                            store.draft = store.draft.isEmpty ? text : text + "\n\n" + store.draft
                        }
                    }
                    stopNotice
                    if sendFailed {
                        Label("Couldn’t save the message on this iPhone. Try again.", systemImage: "exclamationmark.triangle")
                            .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18)
                    }
                    ChatComposer(store: store, send: send)
                }
                .padding(.horizontal, 12).padding(.bottom, 8)
                .task(id: store.key) { await sender.load() }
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

    private func send() {
        let text = store.draft
        let options = SendOptions(continuing: store.metadata)
        sendFailed = false
        Task {
            do {
                try await sender.send(text, options: options)
                if store.draft == text { store.draft = "" }
            } catch SendError.empty, SendError.inProgress {
            } catch {
                sendFailed = true
            }
        }
    }
}

private struct ChatComposer: View {
    @Bindable var store: ChatStore
    let send: () -> Void
    @FocusState private var focused: Bool

    private var sender: ChatSender { store.sender }
    private var hasText: Bool { !store.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private var placeholder: LocalizedStringKey {
        if !sender.queue.entries.isEmpty { return "Add to queue…" }
        if sender.busy { return "Queue a message…" }
        return "Follow up…"
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $store.draft, axis: .vertical)
                .lineLimit(1...8)
                .focused($focused)
                .padding(.vertical, 12)
                .padding(.leading, 18)
                .accessibilityIdentifier("composer")
            trailing.padding(6)
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
    }

    @ViewBuilder private var trailing: some View {
        if hasText {
            Button(action: send) {
                Image(systemName: "arrow.up").font(.body.weight(.semibold)).frame(width: 32, height: 32)
            }
            .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
            .disabled(sender.submitting)
            .accessibilityLabel("Send").accessibilityIdentifier("send")
        } else if sender.stop == .stopping {
            ProgressView().frame(width: 44, height: 44).accessibilityLabel("Stopping")
        } else if sender.canStop {
            Button { Task { await sender.stopTurn() } } label: {
                Image(systemName: "stop.fill").font(.footnote).frame(width: 32, height: 32)
            }
            .buttonStyle(.glassProminent).buttonBorderShape(.circle).tint(.white).foregroundStyle(.black)
            .accessibilityLabel("Stop").accessibilityIdentifier("stop")
        }
    }
}

/// One compact card above the composer, like the Mac's queued messages card. Tap to open; each row can be edited or
/// deleted while the server can't hold it.
private struct QueueCard: View {
    let sender: ChatSender
    let status: SendCardStatus
    let edit: (String) -> Void
    @State private var expanded = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { withAnimation(.snappy) { expanded.toggle() } } label: { header }
                    .buttonStyle(.plain)
                    .accessibilityHint(expanded ? "Hides queued messages" : "Shows queued messages")
                    .accessibilityIdentifier("queue-card")
                action.padding(.trailing, 14)
            }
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

    private var header: some View {
        HStack(spacing: 8) {
            lead
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                subtitle.font(.footnote).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Image(systemName: expanded ? "chevron.down" : "chevron.up").imageScale(.small).accessibilityHidden(true)
        }
        .padding(.leading, 14).frame(minHeight: 48).contentShape(.rect)
    }

    @ViewBuilder private var lead: some View {
        switch status {
        case .starting: ProgressView().controlSize(.small)
        case .queued: Image(systemName: "clock")
        case .offline: Image(systemName: "wifi.slash")
        case .pausedAfterStop: Image(systemName: "pause.circle")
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
        case .notSent(let reason): Text(Self.reason(reason))
        case .unconfirmed: Text("Paused so nothing sends twice")
        }
    }

    @ViewBuilder private var action: some View {
        switch status {
        case .pausedAfterStop:
            Button("Resume") { Task { await sender.resume() } }.frame(minHeight: 44).accessibilityIdentifier("resume-queue")
        case .notSent:
            if let failed = sender.queue.entries.first(where: { $0.state == .notSent }), Self.retryable(failed.reason) {
                Button("Retry") { Task { await sender.retry(failed.id) } }.frame(minHeight: 44).accessibilityIdentifier("retry-send")
            }
        case .unconfirmed:
            Button("Check") { Task { await sender.check() } }
                .frame(minHeight: 44).disabled(sender.checking).accessibilityIdentifier("check-send")
        case .queued, .starting, .offline:
            EmptyView()
        }
    }

    private func row(_ entry: QueuedSend) -> some View {
        HStack(spacing: 10) {
            Text(entry.text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            if entry.editable {
                Button { Task { if let text = await sender.remove(entry.id) { edit(text) } } } label: {
                    Image(systemName: "pencil").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).accessibilityLabel("Edit")
                Button { Task { _ = await sender.remove(entry.id) } } label: {
                    Image(systemName: "trash").frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.borderless).accessibilityLabel("Delete")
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
                Button("Edit", systemImage: "pencil") { Task { if let text = await sender.remove(entry.id) { edit(text) } } }
                if entry.state == .waiting {
                    Button("Move to top", systemImage: "arrow.up") { Task { await sender.moveToTop(entry.id) } }
                }
                Button("Delete", systemImage: "trash", role: .destructive) { Task { _ = await sender.remove(entry.id) } }
            }
        }
        .accessibilityIdentifier("queued-" + entry.id)
    }

    private static func retryable(_ reason: String?) -> Bool {
        switch reason {
        case "workspace_archived", "conversation_deleted", "http_403", "http_404", "mismatched_owner", "payload_too_large":
            false
        default: true
        }
    }

    private static func reason(_ code: String?) -> LocalizedStringKey {
        switch code {
        case "not_received": "The server didn’t receive it"
        case "workspace_archived": "The workspace is archived"
        case "conversation_deleted": "This session was deleted"
        case "workspace_unavailable": "The workspace is unavailable"
        case "prompt_outbox_full": "The workspace’s queue is full"
        case "payload_too_large": "The message is too large"
        case "http_403", "http_404", "mismatched_owner": "You no longer have access"
        case "agent_credentials_unavailable": "The agent isn’t set up for this workspace"
        default: "Couldn’t send"
        }
    }
}
