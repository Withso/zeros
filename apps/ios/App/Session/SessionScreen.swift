import SwiftUI
import ZerosCore

private struct SessionLoaderMoves: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var sessionLoaderMoves: Bool {
        get { self[SessionLoaderMoves.self] }
        set { self[SessionLoaderMoves.self] = newValue }
    }
}

/// One open session: the chat, which runs under Apple's glass at the top and the bottom, one line of notice under the
/// title, and the message field with one card or one row of pills above it.
struct SessionScreen: View {
    @State private var model: SessionModel
    /// The screen's own bottom inset: the home indicator's, or the keyboard's while it shows.
    @State private var safeBottom = BottomGap.ofWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var heightClass
    @State private var cardRoom: CGFloat = 0
    @State private var fieldHeight: CGFloat = 0

    init(store: ChatStore, scope: OrganizationStores, showStatus: @escaping () -> Void,
         select: @escaping (ChatCacheKey) -> Void, focused: Bool = false) {
        let session = SessionModel(store: store, scope: scope, showStatus: showStatus, select: select)
        session.fieldFocused = focused && session.canWrite
        _model = State(initialValue: session)
    }

    private var store: ChatStore { model.store }

    private struct Listening: Equatable {
        let agent: String
        let compactingTurn: String?
    }

    private struct ReceiptRead: Equatable {
        let turn: String
        let changes: Int
    }

    private var receiptRead: ReceiptRead? {
        guard scenePhase != .background, let turn = model.desk.interruptedTurn else { return nil }
        return ReceiptRead(turn: turn, changes: store.sender.receiptChanges)
    }

    private var listening: Listening? {
        guard scenePhase != .background, let agent = model.listensTo else { return nil }
        return Listening(agent: agent, compactingTurn: model.desk.compactingTurn)
    }

    var body: some View {
        @Bindable var model = model
        // One view around whatever the chat shows. Without it all that follows belongs to each of its states, and the message
        // field is made again, without its keyboard, when the chat was read.
        ZStack { SessionTimeline(model: model) }
            .environment(\.sessionLoaderMoves, model.movesChatLoader)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // iOS 27 draws a lighter band with a line under the bar otherwise.
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollEdgeEffectHidden(true, for: .bottom)
            .overlay { SessionTitleGround() }
            .safeAreaInset(edge: .top, spacing: 0) { SessionNoticeBar(model: model) }
            // Not a safeAreaBar: on iOS 26.5 the field in one never learns that it has the keyboard.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                // A chat that can't be shown has nothing to write to.
                if !SessionTimelineState.current(model).isQuiet {
                    bottom.accessibilityHidden(model.showsNewChat)
                }
            }
            .readsBottomInset(into: $safeBottom)
            .ignoresSafeArea(model.field.isAbovePanel ? .keyboard : [], edges: .bottom)
            .environment(\.sessionCardRoom, needsRoom ? cardRoom : 0)
            // Measured always: a phone that turns has its new height before it says that it lies on its side.
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { cardRoom = $0 }
            .background(ZerosColor.canvas)
            .sessionDrop(model: model)
            // The bar shows the title menu; the name is for VoiceOver and the back button's menu.
            .navigationTitle(SessionTitleMenu.title(model))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    SessionTitleMenu(model: model).accessibilityHidden(model.showsNewChat)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    SessionMoreMenu(model: model).accessibilityHidden(model.showsNewChat)
                }
            }
            .sessionWorkspace(model)
            .sheet(item: $model.sheet, onDismiss: model.leftSheet) { $0.content().sessionOver(model, inSheet: true) }
            .fullScreenCover(isPresented: $model.showsNewChat) { NewChatPage(model: model) }
            .sessionOver(model, inSheet: false)
            .navigationDestination(item: $model.pushed) { $0.content() }
            .environment(model)
            // Live questions, while a turn runs. Going to the background closes the connection, and coming back opens it
            // again, when the workspace sends what it still waits on.
            .task(id: listening) {
                guard scenePhase != .background, let agent = model.listensTo else { return }
                await store.asks.run(store.key, agentId: agent)
            }
            .sessionFollowsTasks(model)
            .task(id: model.desk.creatorToName) { await model.desk.nameCreator() }
            .task(id: receiptRead) {
                guard scenePhase != .background else { return }
                await model.desk.readInterruption()
            }
            .task(id: model.desk.planUsage) {
                let desk = model.desk
                while let seconds = desk.hints.update(desk.planUsage) {
                    do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { refreshPlan() }
            }
            .onChange(of: model.isWorking) { _, working in
                if !working { refreshPlan() }
            }
            .task(id: store.key) {
                #if DEBUG
                NewChatFixtureStream.enter(model)
                #endif
                let workspaces = model.workspaces, workspace = model.workspace
                let refresh = workspaces.agentOptions(workspace)?.loading == false && model.canWrite
                async let options: Void = workspaces.loadAgentOptions(workspace, again: refresh)
                await store.sender.load()
                await options
            }
    }

    private func refreshPlan() {
        guard model.canWrite, scenePhase == .active else { return }
        Task { await model.workspaces.loadAgentOptions(model.workspace, again: true) }
    }

    private var needsRoom: Bool { typeSize.isAccessibilitySize || heightClass == .compact }

    private var bottom: some View {
        let showsField = model.canWrite && !model.desk.blocksWriting
        let gap = showsField && !model.field.voice.active ? model.field.gap(safeBottom) : BottomGap.of(safeBottom)
        return VStack(spacing: 0) {
            // The field takes the whole height while it is large.
            if !showsField || !model.field.isFull {
                SessionDock(model: model)
                    .environment(\.sessionSmallCardRoom, !needsRoom || cardRoom == 0 ? 0
                        : max(1, cardRoom - fieldHeight - gap - SessionMetrics.dockGap - SessionDock.cardGap))
                    .environment(\.sessionLoaderMoves, model.movesQueueLoader)
            }
            if showsField {
                SessionComposer(model: model)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fieldHeight = $0 }
            }
        }
        .padding(.horizontal, model.fieldIsOpen ? SessionMetrics.dockMarginWriting : SessionMetrics.dockMargin)
        .padding(.top, model.field.isFull ? SessionField.edge : SessionMetrics.dockGap)
        .padding(.bottom, gap)
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: model.fieldIsOpen)
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: gap)
    }

}

extension BottomGap {
    /// The home indicator's inset, before a screen has measured its own: what stands at its bottom is then right from
    /// the first picture on.
    @MainActor static var ofWindow: CGFloat {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first?.keyWindow?.safeAreaInsets.bottom.rounded() ?? 0
    }
}

/// The chat ends under its title, as on the boards. Apple's own edge only blurs what scrolls behind the bar, so large
/// words stay readable between those of the title, and on iOS 27 an app built with Xcode 26 gets no blur at all there.
private struct SessionTitleGround: View {
    static let fade: CGFloat = 14

    var body: some View {
        GeometryReader { space in
            VStack(spacing: 0) {
                // The fade ends where the chat begins, so that nothing at rest at its top is under it.
                ZerosColor.canvas.frame(height: max(0, space.safeAreaInsets.top + SessionChatMetrics.top - Self.fade))
                LinearGradient(colors: [ZerosColor.canvas, ZerosColor.canvas.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: Self.fade)
                Spacer(minLength: 0)
            }
            // A row of photos runs into the margins beside the notch.
            .ignoresSafeArea(edges: [.top, .horizontal])
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }
}
