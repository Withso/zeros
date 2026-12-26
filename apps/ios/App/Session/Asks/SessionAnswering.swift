import Foundation

/// What you write while the agent asks something.
@MainActor
enum SessionAnswering {
    /// True when the words were the answer to what the agent asks, so they don't go out as a message. Files can't be part
    /// of an answer: they follow it as a message of their own.
    static func take(_ text: String, _ attachments: [DraftAttachment], in model: SessionModel) -> Bool {
        let files = attachments.compactMap(\.ready)
        return model.desk.take(text, files: files.isEmpty ? nil : SendContent(text: "", attachments: files))
    }

    /// What the message field says while the agent asks, else nil.
    static func placeholder(_ model: SessionModel) -> String? { model.desk.placeholder(writing: model.isWriting) }
}
