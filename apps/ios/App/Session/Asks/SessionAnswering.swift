import Foundation

/// What you write while the agent asks something.
@MainActor
enum SessionAnswering {
    /// True when the words were the answer to what the agent asks, so they don't go out as a message. `files`: the message
    /// without its words. They can't be part of an answer, so they follow right behind it.
    static func take(_ text: String, files: SendContent? = nil, in model: SessionModel) -> Bool {
        model.desk.take(text, files: files)
    }

    /// What the message field says while the agent asks, else nil.
    static func placeholder(_ model: SessionModel) -> String? { model.desk.placeholder(writing: model.isWriting) }
}
