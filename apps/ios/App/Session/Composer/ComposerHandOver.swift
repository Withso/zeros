import Foundation
import ZerosCore

/// What you wrote on the screen of a workspace that was still being made goes on in its session's field.
extension ComposerModel {
    /// Behind what stands here. A photo that is still being read has its place at once; `arrived` fills it.
    func add(_ words: String, _ attachments: [DraftAttachment]) {
        if !words.isEmpty { end(with: text.isBlank ? [.words(words)] : text.parts + [.words("\n\n" + words)]) }
        var left = 0
        for attachment in attachments {
            let item = ComposerItem(id: attachment.id, kind: .photo, name: attachment.name, detail: "",
                                    mimeType: "application/octet-stream", size: 0)
            guard hold(item) else {
                left += 1
                continue
            }
            arrived(attachment)
        }
        if left > 0 { note = .leftOut(left) }
    }

    /// It was read, or it can't be.
    func arrived(_ attachment: DraftAttachment) {
        switch attachment.state {
        case .preparing: break
        case .ready(let file), .wontFit(let file): Task { await bring(file) }
        case .tooLarge: end(attachment, .tooLarge)
        case .unsupported: end(attachment, .notAllowed)
        case .failed: end(attachment, .notFound)
        }
    }

    /// Words you spoke there that came after the session opened. They don't go before you send them, not even with a
    /// message that still waits for its files.
    func add(spoken words: String) {
        if isLeaving { send { _ in } }
        let words = words.trimmingCharacters(in: .whitespaces)
        end(with: text.isBlank ? [.words(words)] : text.parts + [.words((text.string.last?.isWhitespace == true ? "" : " ") + words)])
    }

    private func end(with parts: [ComposerText.Part]) {
        text = ComposerText(parts)
        selection = NSRange(location: text.string.utf16.count, length: 0)
    }

    private func end(_ attachment: DraftAttachment, _ state: ComposerItem.State) {
        place(ComposerItem(id: attachment.id, kind: .file, name: attachment.name, detail: "",
                           mimeType: "application/octet-stream", size: 0, state: state))
    }
}
