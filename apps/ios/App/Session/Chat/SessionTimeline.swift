import SwiftUI
import ZerosCore

/// The chat of a session: its messages, or why there are none.
struct SessionTimeline: View {
    let model: SessionModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    private var store: ChatStore { model.store }

    var body: some View {
        let state = SessionTimelineState.current(model)
        Group {
            switch state {
            // Also until the phone has looked for a saved copy. The lines of the screen before would blink otherwise.
            case .loading: SessionSkeleton()
            case .failed: QuietScreen(line: "Couldn’t load this chat", button: "Try again", busy: isReading) { retry() }
            case .offline: QuietScreen(line: "You’re offline", button: "Try again", busy: isReading) { retry() }
            case .gone: SessionGone { dismiss() }
            case .empty: Color.clear
            case .chat:
                // Only the presenting chat can linger behind New chat. Keep the
                // retry buttons outside the presenting view’s accessibility modifier.
                SessionTimelineScroll(model: model)
                    .accessibilityHidden(model.showsNewChat)
            }
        }
        // The first message may still be in the waiting card, leaving the timeline empty.
        .onChange(of: state == .empty && model.canWrite && !model.openedAfterSend ? model.key : nil, initial: true) { _, new in
            if new != nil { model.fieldFocused = true }
        }
        // Both change by themselves: what didn't load is tried again when you come back, and when the network does.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, state == .failed || state == .offline { retry() }
        }
        .onChange(of: store.sender.pathOnline) { _, online in
            if online, state != .gone { retry() }
        }
        .onChange(of: store.transcript.ended) {
            // A failed read alone leaves the saved rows in place. The list can confirm a deletion.
            guard !store.transcript.loading, store.transcript.missed, !store.requestedOlder, store.sender.pathOnline else { return }
            let workspaces = model.workspaces, workspace = model.workspace
            Task { await workspaces.loadSessions(in: workspace) }
        }
        .task(id: model.key) { await store.loadStart() }
        .task(id: model.key) { await model.chat.follow(model) }
    }

    private var isReading: Bool { store.transcript.loading || model.workspaces.sessions(in: model.workspace)?.loading == true }

    private func retry() {
        let store = store
        Task {
            if store.metadata == nil { await store.lookUpSummary() } else { await store.open() }
        }
    }
}

/// In the place of a chat that was deleted, or that you may not open any more.
struct SessionGone: View {
    let leave: () -> Void

    var body: some View {
        QuietScreen(line: "This chat is no longer available", button: "Back to Home", action: leave)
            .background(ZerosColor.canvas)
            .accessibilityIdentifier("session-gone")
    }
}
