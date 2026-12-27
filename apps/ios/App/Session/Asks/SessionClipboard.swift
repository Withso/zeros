import UIKit

/// Copies words on this iPhone only: what the agent writes isn't sent to your other devices.
enum SessionClipboard {
    static func copy(_ text: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
    }
}
