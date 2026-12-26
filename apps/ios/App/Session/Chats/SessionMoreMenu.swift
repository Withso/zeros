import SwiftUI

/// What you can do with this chat and its workspace.
struct SessionMoreMenu: View {
    let model: SessionModel

    var body: some View {
        Menu {
            Button("Workspace status", action: model.showStatus)
        } label: {
            Label { Text("More") } icon: { Image("lucide-ellipsis") }
        }
    }
}
