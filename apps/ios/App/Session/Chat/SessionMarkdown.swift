import SwiftUI

/// An agent's text as it is read.
struct SessionMarkdown: View {
    let blocks: [SessionBlock]
    let model: SessionModel
    /// Its last words come in softly while they are written.
    var isWriting = false

    var body: some View { EmptyView() }
}
