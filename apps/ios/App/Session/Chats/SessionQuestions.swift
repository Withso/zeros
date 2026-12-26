import SwiftUI
import ZerosCore

extension View {
    /// Apple's alerts for what needs a yes: renaming and closing a chat, merging, archiving. A sheet has its own, because
    /// the screen below it can't show one while it is open.
    func sessionQuestions(_ model: SessionModel, inSheet: Bool = false) -> some View { self }
}
