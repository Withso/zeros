#if DEBUG
import SwiftUI
import ZerosCore

/// The small sheet of the share extension with made-up chats: `share-32` as drawn, `share-32-tiles` with what else a
/// tile can say. `share-inbox` gives the real extension three chats, and lists what it left.
struct ComposerShareLab: View {
    let name: String

    var body: some View {
        if name == "share-inbox" { ShareInboxLab() } else { ShareSheetLab(hasMany: name == "share-32-tiles") }
    }

    static var chats: [SharedChat] {
        [("Working rows", "iOS native redesign", 60.0), ("Bottom bar", "iOS native redesign", 600),
         ("Parity executor", "Parity executor", 7200)].map { title, workspace, ago in
            SharedChat(key: ChatCacheKey(environment: "lab", accountID: "lab", organizationID: "lab",
                                         workspaceID: workspace, chatID: title),
                       title: title, repository: "zeros", workspace: workspace,
                       usedAt: Date(timeIntervalSinceNow: -ago))
        }
    }

    /// What was sent, in words: "Bottom bar: look, 1 file".
    static func words(_ message: SharedMessage) -> String {
        "\(message.chat.chatID): \(message.text), \(message.items.count) file"
    }
}

private struct ShareSheetLab: View {
    @State private var share = ComposerShare(chats: ComposerShareLab.chats)
    @State private var pictures: [String: UIImage] = [:]
    @State private var sent: String?
    let hasMany: Bool

    var body: some View {
        ComposerLabPage { if let sent { Text(verbatim: sent).accessibilityIdentifier("lab-sent") } }
            .sheet(isPresented: .constant(sent == nil)) {
                ComposerShareSheet(share: share, pictures: pictures, remove: { share.remove($0) },
                                   close: { sent = "closed" },
                                   send: { sent = share.message(at: Date()).map(ComposerShareLab.words) })
                    .presentationDetents([.height(ComposerShareSheet.height), .large])
                    .presentationDragIndicator(.visible)
            }
            .task {
                guard share.items.isEmpty else { return }
                pictures["photo"] = UIGraphicsImageRenderer(size: CGSize(width: 192, height: 192)).image { context in
                    UIColor.systemIndigo.setFill()
                    context.fill(CGRect(x: 0, y: 0, width: 192, height: 192))
                }
                share.add(Self.item("photo", .photo, "Photo.png", .waiting))
                guard hasMany else { return }
                share.add(Self.item("notes", .file, "notes.pdf", .waiting))
                share.add(Self.item("zip", .file, "old-assets.zip", .notAllowed))
                share.add(Self.item("film", .video, "film.mov", .preparing))
            }
    }

    private static func item(_ id: String, _ kind: ComposerItem.Kind, _ name: String,
                             _ state: ComposerItem.State) -> ComposerItem {
        ComposerItem(id: id, kind: kind, name: name, detail: state == .waiting ? "1.2 MB" : "",
                     mimeType: "application/octet-stream", size: 1_200_000, file: id, state: state)
    }
}

private struct ShareInboxLab: View {
    @State private var arrived = ""

    var body: some View {
        ComposerLabPage { Text(verbatim: arrived).accessibilityIdentifier("lab-inbox") }
            .task {
                guard let inbox = Bundle.main.bundleIdentifier.flatMap(AppChannel.init(rawValue:))
                    .flatMap({ SharedInbox(channel: $0) }) else { return arrived = "no share extension" }
                let chats = ComposerShareLab.chats
                for chat in chats.reversed() {
                    try? await inbox.use(chat)
                    ShareSuggestions.sent(to: chat)
                }
                let messages = try? await inbox.messages(of: chats[0].key.workspace.account)
                arrived = "ready " + (messages ?? []).map(ComposerShareLab.words).joined(separator: "; ")
            }
    }
}
#endif
