import SwiftUI
import ZerosCore

/// Reuse the chat preference before the workspace or its list of chats exists.
struct WorkspaceWaitingMenu: View {
    var stop: (() -> Void)?

    var body: some View {
        @Bindable var settings = SessionChatSettings.shared
        Menu {
            Toggle(isOn: $settings.showsNotes) {
                Label { Text("In-between messages") } icon: { Image("lucide-message-square") }
            }
            if let stop {
                Button(action: stop) { Label("Stop", image: "lucide-square") }
                    .accessibilityIdentifier("stop-workspace")
            }
        } label: {
            Label { Text("More") } icon: { Image("lucide-ellipsis") }
        }
        .menuOrder(.fixed)
    }
}

/// The timer text redraws itself. Wake its surrounding words just once, including
/// when reopening a start whose original deadline is already in the past.
struct WorkspaceWaitClock<Content: View>: View {
    let since: Date?
    @ViewBuilder let content: (Date) -> Content
    @Environment(\.scenePhase) private var phase
    @State private var tick = Date()

    var body: some View {
        let deadline = phase == .active ? since?.addingTimeInterval(90) : nil
        content(max(tick, Date()))
            .task(id: deadline) {
                guard let deadline else { return }
                do {
                    while deadline > Date() {
                        try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)), tolerance: .zero)
                    }
                    try Task.checkCancellation()
                    tick = Date()
                } catch {}
            }
    }
}

extension SessionQueuedMessage {
    init(pending: PendingMessage, editable: Bool, retry: Bool = false) {
        id = pending.id
        text = pending.text
        attachments = pending.names
        canSendNow = retry
        canChange = editable && pending.sharedFiles.isEmpty
        canDelete = editable
        movable = false
        canGoFirst = false
        place = nil
    }
}

private extension SessionQueueWords {
    init(count: Int, reason: String, moving: Bool, error: Bool) {
        title = count == 1 ? String(localized: "Queued messages") : sessionCounted("^[\(count) queued message](inflect: true)")
        line = reason
        isReason = true
        loads = moving
        isBad = error
        button = nil
    }
}

/// The journal owns these messages until admission. Opening the queue replaces
/// its preview with the chat's measured rows, without making a second card.
struct WorkspaceWaitingCard<Action: View>: View {
    let preview: [String]
    let rows: [SessionQueuedMessage]
    let reason: String
    let moving: Bool
    let since: Date?
    var error = false
    var previewLineLimit: Int? = 1
    let act: (SessionQueueRowAction) -> Void
    @ViewBuilder let action: () -> Action
    @State private var expanded = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        if expanded && !rows.isEmpty {
            let words = SessionQueueWords(count: rows.count, reason: reason, moving: moving, error: error)
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 10))
            SessionCard(spacing: 0, padding: EdgeInsets()) {
                layout {
                    Button(action: toggle) {
                        SessionQueueHead(words: words, form: .opened, detail: .reason, chevron: rows.count > 1, since: since)
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: words.title + ", " + reason))
                    .accessibilityValue("Expanded")
                    .accessibilityIdentifier("pending-card")
                    action().padding(.leading, typeSize.isAccessibilitySize ? 16 : 0).padding(.trailing, 10)
                }
                SessionQueueList(messages: rows, act: act).padding(.bottom, 6)
            }
        } else {
            SessionWaitingCard(messages: preview, reason: reason, isError: error, moving: moving, since: since,
                               previewLineLimit: previewLineLimit, id: "pending-card", open: toggle, action: action)
        }
    }

    private func toggle() {
        guard !rows.isEmpty else { return }
        withAnimation(reduced ? nil : .snappy) { expanded.toggle() }
    }
}
