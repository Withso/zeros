import SwiftUI

extension SessionDesk {
    var waitingBehindError: String? {
        guard !asksAboutStop, sender.editing == nil, let trouble, !trouble.isHint, let count = queue?.count else { return nil }
        return count == 1 ? String(localized: "1 message waits") : String(localized: "\(count) messages wait")
    }
}

/// What went wrong in the last turn, with the one step that helps. A Stop without an answer comes before it.
struct SessionErrorCard: SessionDockCard {
    let desk: SessionDesk
    private let focused: Bool
    @State private var opened: String?
    @Environment(\.accessibilityReduceMotion) private var reduced

    init(model: SessionModel) { self.init(desk: model.desk, focused: model.fieldFocused) }

    init(desk: SessionDesk, focused: Bool = false) {
        self.desk = desk
        self.focused = focused
    }

    static func isShown(_ model: SessionModel) -> Bool { model.desk.shown.contains(.error) }

    var body: some View {
        if desk.asksAboutStop {
            SessionStopCard(message: desk.stopCardTitle, checking: desk.sender.checkingStop) { desk.checkStop() }
        } else if let trouble = desk.trouble {
            let waiting = desk.waitingBehindError
            if opened == trouble.id, waiting != nil {
                SessionQueueCard(desk: desk, onFold: { opened = nil })
                    .onChange(of: focused) { if focused { opened = nil } }
                    .transition(.sessionCard)
            } else {
                SessionTroubleCard(trouble: trouble, working: desk.acting, act: { desk.act($0, on: trouble) }, close: close(trouble),
                                   models: desk.models(for: trouble), waiting: waiting, openQueue: {
                    withAnimation(reduced ? nil : .snappy) { opened = trouble.id }
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                })
                .id(trouble.id)
                .transition(.sessionCard)
                .onAppear { opened = nil }
            }
        }
    }

    private func close(_ trouble: SessionTrouble) -> (() -> Void)? {
        desk.canClose(trouble) ? { withAnimation(.snappy) { desk.close(trouble) } } : nil
    }
}
