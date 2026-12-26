import SwiftUI

/// The repository’s setup, while it runs.
struct SessionSetupLine: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
