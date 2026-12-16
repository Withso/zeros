import Foundation

/// A photo or text file sent inside a message. The server takes a prompt request of up to 8 MiB and has no upload
/// route for iOS, so an attachment rides in the request itself: an image block for the agent, and a name-only entry in
/// the message bubble so the transcript never holds the bytes.
public struct PromptAttachment: Sendable, Equatable, Identifiable {
    public enum Content: Sendable, Equatable {
        case image(Data, mimeType: String)
        case text(String)
    }

    public let id: String
    public let name: String
    public let content: Content
    /// What it adds to the encoded request: its prompt block and its bubble entry, JSON-escaped.
    public let requestBytes: Int

    public init(id: String, name: String, content: Content) {
        self.id = id
        self.name = name
        self.content = content
        let entry = Self.jsonLength(name) + 96
        switch content {
        case .image(let data, _):
            requestBytes = Self.jsonLength(data.base64EncodedString()) + entry + 96
        case .text(let text):
            requestBytes = Self.jsonLength(Self.fileBlock(name: name, text: text)) + entry + 64
        }
    }

    /// The control plane's request body limit (CLOUD_V2_MAX_PROMPT_BYTES).
    public static let maxRequestBytes = 8 * 1024 * 1024
    /// The most attachments one message bubble may list (the server's prompt contract).
    public static let maxCount = 100
    /// Room for the request's other fields.
    static let requestReserve = 64 * 1024

    public var kind: CloudPromptAttachmentKind {
        switch content {
        case .image: .image
        case .text: .text
        }
    }

    public var mimeType: String {
        switch content {
        case .image(_, let mimeType): mimeType
        case .text: "text/plain"
        }
    }

    /// The file's own size.
    public var size: Int {
        switch content {
        case .image(let data, _): data.count
        case .text(let text): text.utf8.count
        }
    }

    /// Which attachments, taken in order, fit in one request with the text. One that doesn't fit is skipped and the
    /// rest are still tried, so a later small file can go when an earlier large one can't.
    public static func fitting(_ attachments: [PromptAttachment], text: String) -> [Bool] {
        // With attachments the text is sent three times: the prompt block, the bubble's retryText and displayText.
        var total = jsonLength(text) * 3 + requestReserve
        var count = 0
        return attachments.map { attachment in
            let next = total.addingReportingOverflow(attachment.requestBytes)
            guard count < maxCount, !next.overflow, next.partialValue <= maxRequestBytes else { return false }
            total = next.partialValue
            count += 1
            return true
        }
    }

    /// Whether the attachments and text fit in one request.
    public static func fit(_ attachments: [PromptAttachment], text: String) -> Bool {
        fitting(attachments, text: text).allSatisfy { $0 }
    }

    /// Bytes as JSONEncoder writes the string: quoted, with quotes, backslashes, slashes and control characters escaped.
    static func jsonLength(_ string: String) -> Int {
        string.utf8.reduce(2) { total, byte in
            total + (byte == 0x22 || byte == 0x5C || byte == 0x2F ? 2 : byte < 0x20 ? 6 : 1)
        }
    }

    /// The prompt blocks for a message: the text, then each attachment in order. A photo-only message has no text
    /// block, because the Claude API refuses an empty one.
    public static func prompt(text: String, attachments: [PromptAttachment]) -> [CloudPromptContent] {
        (text.isEmpty ? [] : [.text(text: text, annotations: nil)]) + attachments.map(\.block)
    }

    /// Display fields for the message bubble. Nil without attachments, so a plain message is sent as before.
    public static func bubble(text: String, attachments: [PromptAttachment]) -> CloudPromptBubble? {
        guard !attachments.isEmpty else { return nil }
        return CloudPromptBubble(retryText: text, displayText: text, attachments: attachments.map {
            CloudPromptAttachment(name: $0.name, mimeType: $0.mimeType, kind: $0.kind, size: Double($0.size))
        })
    }

    /// The text and attachments of a saved message, so it can go back into the composer.
    public static func recover(_ request: CloudPromptRequest) -> (text: String, attachments: [PromptAttachment]) {
        let named = request.bubble?.attachments ?? []
        guard !named.isEmpty else {
            guard case .text(let text, _)? = request.prompt.first else { return ("", []) }
            return (text, [])
        }
        let text = request.bubble?.retryText ?? ""
        // The attachment blocks are the last ones, after the text block when there is text.
        let attachments = zip(named, request.prompt.suffix(named.count)).enumerated().compactMap { index, pair -> PromptAttachment? in
            let (entry, block) = pair
            let id = "\(request.userMessageId)-\(index)"
            switch block {
            case .image(let data, let mimeType, _, _):
                return Data(base64Encoded: data).map { PromptAttachment(id: id, name: entry.name, content: .image($0, mimeType: mimeType)) }
            case .text(let wrapped, _):
                return unwrap(wrapped).map { PromptAttachment(id: id, name: entry.name, content: .text($0)) }
            default:
                return nil
            }
        }
        return (text, attachments)
    }

    var block: CloudPromptContent {
        switch content {
        case .image(let data, let mimeType):
            .image(data: data.base64EncodedString(), mimeType: mimeType, uri: nil, annotations: nil)
        case .text(let text):
            // The Mac's inline file block, so every agent reads the file the same way.
            .text(text: Self.fileBlock(name: name, text: text), annotations: nil)
        }
    }

    private static func fileBlock(name: String, text: String) -> String {
        "<file name=\"\(name.replacingOccurrences(of: "\"", with: "'"))\">\n\(text)\n</file>"
    }

    private static func unwrap(_ block: String) -> String? {
        guard block.hasPrefix("<file name=\""), block.hasSuffix("\n</file>"),
              let start = block.range(of: "\">\n") else { return nil }
        let end = block.index(block.endIndex, offsetBy: -"\n</file>".count)
        guard start.upperBound <= end else { return nil }
        return String(block[start.upperBound..<end])
    }
}
