import Intents
import UIKit
import ZerosCore

/// Your last chats in the top row of Apple's share sheet. iOS shows them by itself, from the messages it was told you
/// sent; the app and the extension both tell it.
nonisolated struct ShareSuggestions: ShareSuggesting {
    /// You sent a message to this chat.
    static func sent(to chat: SharedChat) {
        guard chat.safeToShare else { return }
        let intent = INSendMessageIntent(
            recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil,
            speakableGroupName: INSpeakableString(spokenPhrase: chat.title), conversationIdentifier: chat.id,
            serviceName: nil, sender: nil, attachments: nil)
        intent.setImage(picture(chat.title), forParameterNamed: \.speakableGroupName)
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .outgoing
        interaction.groupIdentifier = group(chat.key.workspace)
        interaction.donate(completion: nil)
    }

    func forget(_ workspace: ChatCacheKey.Workspace) {
        INInteraction.delete(with: Self.group(workspace), completion: nil)
    }

    func forgetAll() { INInteraction.deleteAll(completion: nil) }

    private static func group(_ workspace: ChatCacheKey.Workspace) -> String {
        [workspace.organizationID, workspace.workspaceID].joined(separator: "/").lowercased()
    }

    /// The chat's first letter on grey. iOS cuts it round, puts Zeros' icon on its corner, and wants 360 pixels.
    private static func picture(_ title: String) -> INImage? {
        let side: CGFloat = 360
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let letter = title.first { $0.isLetter || $0.isNumber }.map { String($0).uppercased() } ?? "Z"
        let size = CGSize(width: side, height: side)
        let picture = UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            UIColor(red: 0x3A / 255, green: 0x3A / 255, blue: 0x3C / 255, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let words = NSAttributedString(string: letter, attributes: [
                .font: UIFont.systemFont(ofSize: side / 3, weight: .semibold),
                .foregroundColor: UIColor(white: 0xEB / 255, alpha: 1),
            ])
            let taken = words.size()
            words.draw(at: CGPoint(x: (side - taken.width) / 2, y: (side - taken.height) / 2))
        }
        return INImage(imageData: picture)
    }
}
