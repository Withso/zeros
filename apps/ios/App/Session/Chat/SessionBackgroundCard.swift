import SwiftUI

/// Helpers and commands that go on while you talk with the agent.
struct SessionBackgroundCard: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
