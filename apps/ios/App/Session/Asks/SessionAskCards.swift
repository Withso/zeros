import SwiftUI

/// What the agent asks: a question, an approval or a plan.
struct SessionAskCards: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
