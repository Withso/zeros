import SwiftUI
import ZerosCore

/// One open session: the chat, which runs under Apple's glass at the top and the bottom, one line of notice under the
/// title, and the message field with at most two cards above it.
struct SessionScreen: View {
    @State private var model: SessionModel
    /// The screen's own bottom inset: the home indicator's, or the keyboard's while it shows.
    @State private var safeBottom: CGFloat = 0
    @Environment(\.scenePhase) private var scenePhase

    init(store: ChatStore, scope: OrganizationStores, showStatus: @escaping () -> Void,
         select: @escaping (ChatCacheKey) -> Void) {
        _model = State(initialValue: SessionModel(store: store, scope: scope, showStatus: showStatus, select: select))
    }

    private var store: ChatStore { model.store }

    var body: some View {
        @Bindable var model = model
        SessionTimeline(model: model)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .safeAreaInset(edge: .top, spacing: 0) { SessionNoticeBar(model: model) }
            .safeAreaBar(edge: .bottom, spacing: 0) { bottom }
            .readsBottomInset(into: $safeBottom)
            .background(ZerosColor.canvas)
            .sessionDrop(model: model)
            // The bar shows the title menu; the name is for VoiceOver and the back button's menu.
            .navigationTitle(SessionTitleMenu.title(model))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { SessionTitleMenu(model: model) }
                ToolbarItem(placement: .topBarTrailing) { SessionMoreMenu(model: model) }
            }
            .sheet(item: $model.sheet) { $0.content() }
            .navigationDestination(item: $model.pushed) { $0.content() }
            // Live questions, while a turn runs. Going to the background closes the connection, and coming back opens it
            // again, when the workspace sends what it still waits on.
            .task(id: scenePhase == .background ? nil : model.listensTo) {
                guard scenePhase != .background, let agent = model.listensTo else { return }
                await store.asks.run(store.key, agentId: agent)
            }
            .task(id: store.key) {
                let workspaces = model.workspaces, workspace = model.workspace
                async let options: Void = workspaces.loadAgentOptions(workspace)
                await store.sender.load()
                await options
            }
    }

    private var bottom: some View {
        VStack(spacing: SessionMetrics.dockGap) {
            // The field takes the whole height while it is large.
            if !model.field.isFull { SessionDock(model: model) }
            if model.canWrite { SessionComposer(model: model) }
        }
        .padding(.horizontal, model.fieldIsOpen ? SessionMetrics.dockMarginWriting : SessionMetrics.dockMargin)
        .padding(.top, SessionMetrics.dockGap)
        .padding(.bottom, model.field.gap(safeBottom))
        .animation(.snappy(duration: 0.25), value: model.fieldIsOpen)
        .animation(.snappy(duration: 0.3), value: model.field.gap(safeBottom))
    }
}
