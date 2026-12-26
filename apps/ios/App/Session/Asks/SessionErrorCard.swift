import SwiftUI

/// What went wrong in the last turn, with the one step that helps.
struct SessionErrorCard: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
