import SwiftUI

/// The workspace’s changes and its pull request, with the next step.
struct SessionPullRequestPill: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { false }

    var body: some View { EmptyView() }
}
