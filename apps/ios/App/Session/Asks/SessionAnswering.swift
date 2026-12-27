import Foundation

/// What you write while the agent asks something.
enum SessionAnswering {
    /// True when the words were the answer to what the agent asks, so they don't go out as a message.
    static func take(_ text: String, _ attachments: [DraftAttachment], in model: SessionModel) -> Bool { false }

    /// What the message field says while the agent asks, else nil.
    static func placeholder(_ model: SessionModel) -> String? { nil }
}
