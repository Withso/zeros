import SwiftUI

/// Stops the agent. It stands beside Send and never takes its place.
struct SessionStopButton: View {
    let desk: SessionDesk
    var side: CGFloat = 40

    init(model: SessionModel, side: CGFloat = 40) { self.init(desk: model.desk, side: side) }

    init(desk: SessionDesk, side: CGFloat = 40) {
        self.desk = desk
        self.side = side
    }

    static func isShown(_ model: SessionModel) -> Bool { model.desk.showsStop }

    var body: some View {
        if desk.showsStop { SessionStopDisc(state: desk.sender.isStopping ? .stopping : desk.sender.stop, side: side) { desk.stop() } }
    }
}
