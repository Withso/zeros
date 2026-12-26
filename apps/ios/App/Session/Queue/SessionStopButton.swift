import SwiftUI

/// Stops the agent. It stands beside Send and never takes its place.
struct SessionStopButton: View {
    let model: SessionModel
    var side: CGFloat = 40

    static func isShown(_ model: SessionModel) -> Bool { model.store.sender.atWork }

    var body: some View { EmptyView() }
}
