import Foundation

/// Something you bring with a message: a photo, a video, a file, a long pasted text, another chat, a quote or a review
/// comment. It stands as a tile above your words, and its bytes lie in a file on this iPhone until they are uploaded.
public struct ComposerItem: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Codable, Sendable {
        case photo, video, file
        /// More text than fits in the field.
        case pastedText
        case chat, quote, comment
    }

    /// Also the attachment's id in the workspace: letters, digits, "_" and "-".
    public let id: String
    public let kind: Kind
    /// The file's name, which the agent reads.
    public let name: String
    /// What the tile says in the name's place: a chat's title, the words of a quote.
    public var label: String?
    /// The tile's second line while nothing else has to be said: "2.1 MB", "214 lines", "Chat", "ActivityLead.swift, line 42".
    public let detail: String
    public let mimeType: String
    public let size: Int
    /// The copy on this iPhone, a name inside the composer's own folder. Nil for one that was never copied: too large,
    /// not allowed or not found.
    public var file: String?
    /// Several pictures made from one video, or files dropped together, that the Mac shows as one.
    public var group: CloudPromptSegmentGroupName?
    /// Where to reopen a review after restoring a draft. Its words travel in the attachment.
    public var review: ReviewComment.Reference?

    /// Optional for old drafts and quotes selected outside the chat timeline.
    public struct Quote: Codable, Sendable, Equatable {
        public let chatID: String
        public let answerID: String

        public init(chatID: String, answerID: String) {
            self.chatID = chatID
            self.answerID = answerID
        }
    }
    public var quote: Quote?

    public func quotedAnswer(in chatID: String) -> String? {
        guard kind == .quote, let quote, quote.chatID == chatID else { return nil }
        return quote.answerID
    }

    public var state: State

    public enum State: Codable, Sendable, Equatable {
        /// Being read or copied on this iPhone.
        case preparing
        /// Waits for its turn: two files go up at a time.
        case waiting
        case uploading(sent: Int)
        /// In the workspace, at this path from its root and at this absolute one.
        case uploaded(path: String, absolutePath: String)
        /// The app tried three times. The message waits until you try again or take it away.
        case failed
        /// These three can't go. They stay behind in the field and never hold the message back.
        case tooLarge, notAllowed, notFound
    }

    public init(id: String, kind: Kind, name: String, label: String? = nil, detail: String, mimeType: String, size: Int, file: String? = nil,
                group: CloudPromptSegmentGroupName? = nil, state: State = .preparing) {
        self.id = id
        self.kind = kind
        self.name = name
        self.label = label
        self.detail = detail
        self.mimeType = mimeType
        self.size = size
        self.file = file
        self.group = group
        self.state = state
    }

    /// It can never go with a message.
    public var staysBehind: Bool {
        switch state {
        case .tooLarge, .notAllowed, .notFound: true
        case .preparing, .waiting, .uploading, .uploaded, .failed: false
        }
    }
}

public struct CloudPromptSegmentGroupName: Codable, Sendable, Equatable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}
