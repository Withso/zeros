import SwiftUI

/// What went wrong in the last turn, with the one step that helps. A Stop without an answer comes before it.
struct SessionErrorCard: SessionDockCard {
    let desk: SessionDesk

    init(model: SessionModel) { self.init(desk: model.desk) }

    init(desk: SessionDesk) { self.desk = desk }

    static func isShown(_ model: SessionModel) -> Bool { model.desk.shown.contains(.error) }

    var body: some View {
        if desk.asksAboutStop {
            SessionStopCard(checking: desk.sender.checkingStop) { desk.checkStop() }
        } else if let trouble = desk.trouble {
            SessionTroubleCard(trouble: trouble, working: desk.acting, act: { desk.act($0, on: trouble) }, close: close(trouble),
                               models: SessionModelChoice(desk, without: trouble.missingModel) { desk.act(.chooseModel, on: trouble) })
                .id(trouble.id)
        }
    }

    private func close(_ trouble: SessionTrouble) -> (() -> Void)? {
        desk.canClose(trouble) ? { withAnimation(.snappy) { desk.close(trouble) } } : nil
    }
}
