import SwiftUI

/// Apple's menu on the field's +. The first three bring something from this iPhone; the others open what @, # and /
/// open while you type, and your chats.
struct ComposerAddMenu: View {
    var side: CGFloat = ComposerSize.button
    let photos: () -> Void
    /// Nil without a camera.
    let camera: (() -> Void)?
    let files: () -> Void
    let chat: () -> Void
    let repositoryFile: () -> Void
    let pullRequest: () -> Void
    let commands: () -> Void

    var body: some View {
        Menu {
            row("Photos", "lucide-image", photos)
            if let camera { row("Camera", "lucide-camera", camera) }
            row("Files", "lucide-folder", files)
            Divider()
            row("Another chat", "lucide-message-square", chat)
            row("File from the repository", "lucide-file-text", repositoryFile)
            row("Pull request", "lucide-git-pull-request", pullRequest)
            row("Commands and skills", "lucide-book", commands)
        } label: {
            ComposerRoundFace(image: "lucide-plus", side: side)
        }
        // Apple turns a menu around when it opens upwards.
        .menuOrder(.fixed)
        .composerTouch(side)
        .accessibilityLabel("Add")
        .accessibilityIdentifier("composer-add")
    }

    private func row(_ title: LocalizedStringKey, _ image: String, _ perform: @escaping () -> Void) -> some View {
        Button(action: perform) { Label(title, image: image) }
    }
}
