import SwiftUI

/// Your messages that wait to be sent.
struct SessionQueueCard: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
