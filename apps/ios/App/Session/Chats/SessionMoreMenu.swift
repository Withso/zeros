import SwiftUI
import ZerosCore

/// What you can do with this chat and its workspace: first what is done often, then what is looked up, then the chat
/// itself. What isn't possible here is left out.
struct SessionMoreMenu: View {
    let model: SessionModel

    var body: some View {
        Menu {
            Section { often }
            Section { looks }
            Section { chat }
        } label: {
            Label { Text("More") } icon: { Image("lucide-ellipsis") }
        }
        .menuOrder(.fixed)
    }

    @ViewBuilder private var often: some View {
        if model.canStartChat {
            item("New chat", "lucide-plus") { model.newChat() }.disabled(model.isBlank)
        }
        item("Your messages", "lucide-list-todo") { model.showOwnMessages() }
        item("Changes", "lucide-square-pen") { model.showChanges() }
        item("Pull request", "lucide-git-pull-request") { model.showPullRequest() }
    }

    @ViewBuilder private var looks: some View {
        @Bindable var chat = model.chat
        Menu {
            item("Tools", "lucide-plug") { model.showTools() }
            item("Context and limits", "lucide-gauge") { model.showLimits() }
            item("Workspace details", "lucide-cloud") { model.showWorkspaceDetails() }
        } label: {
            Label { Text("Details") } icon: { Image("lucide-info") }
        }
        Toggle(isOn: $chat.showsNotes) {
            Label { Text("In-between messages") } icon: { Image("lucide-message-square") }
        }
    }

    @ViewBuilder private var chat: some View {
        let chat = model.listedChat
        if model.isListed {
            if model.canEditChats, !chat.isClosed { item("Rename", "lucide-pencil") { model.askForName(of: chat) } }
            SessionShareMenu(model: model)
        }
        if chat.isClosed {
            if model.canEditChats { item("Open again", "lucide-rotate-ccw") { model.reopen(chat) } }
        } else if model.canClose(chat) {
            item("Close chat", "lucide-x") { model.close(chat) }
        }
    }

    private func item(_ title: LocalizedStringKey, _ image: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Label { Text(title) } icon: { Image(image) } }
    }
}

/// "Copy or share", one step deeper.
private struct SessionShareMenu: View {
    let model: SessionModel

    var body: some View {
        Menu {
            Section {
                Button { model.copyTranscript(.concise) } label: {
                    Label { Text("Copy concise transcript") } icon: { Image("lucide-copy") }
                }
                Button { model.copyTranscript(.full) } label: {
                    Label { Text("Copy full transcript") } icon: { Image("lucide-list-todo") }
                }
            }
            Section {
                if let link = model.chatLink {
                    Button { model.copyLink() } label: { Label { Text("Copy link") } icon: { Image("lucide-link") } }
                    ShareLink(item: link, subject: Text(verbatim: model.listedChat.name), preview: SharePreview(model.listedChat.name)) { share }
                } else {
                    Button { model.shareTranscript() } label: { share }
                }
            }
        } label: {
            Label { Text("Copy or share") } icon: { Image("lucide-share") }
        }
    }

    private var share: some View { Label { Text("Share…") } icon: { Image("lucide-share") } }
}
