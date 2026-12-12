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

    public init(id: String, name: String, content: Content) {
        self.id = id
        self.name = name
        self.content = content
    }

    /// The control plane's request body limit (CLOUD_V2_MAX_PROMPT_BYTES).
    public static let maxRequestBytes = 8 * 1024 * 1024
    /// Room for the message text and the request's other fields.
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

    /// What it adds to the request: base64 for an image, the escaped file block for text.
    public var requestBytes: Int {
        switch content {
        case .image(let data, _): (data.count + 2) / 3 * 4
        case .text: (try? JSONEncoder().encode(block).count) ?? .max
        }
    }

    /// Whether the attachments and text fit in one request.
    public static func fit(_ attachments: [PromptAttachment], text: String) -> Bool {
        let bytes = attachments.reduce(text.utf8.count * 2) { total, attachment in
            total.addingReportingOverflow(attachment.requestBytes).partialValue
        }
        return bytes <= maxRequestBytes - requestReserve
    }

    /// The prompt blocks for a message: the text, then each attachment in order.
    public static func prompt(text: String, attachments: [PromptAttachment]) -> [CloudPromptContent] {
        [.text(text: text, annotations: nil)] + attachments.map(\.block)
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
        guard case .text(let text, _)? = request.prompt.first else { return ("", []) }
        let named = request.bubble?.attachments ?? []
        let attachments = zip(named, request.prompt.dropFirst()).enumerated().compactMap { index, pair -> PromptAttachment? in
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
            .text(text: "<file name=\"\(name.replacingOccurrences(of: "\"", with: "'"))\">\n\(text)\n</file>", annotations: nil)
        }
    }

    private static func unwrap(_ block: String) -> String? {
        guard block.hasPrefix("<file name=\""), block.hasSuffix("\n</file>"),
              let start = block.range(of: "\">\n") else { return nil }
        let end = block.index(block.endIndex, offsetBy: -"\n</file>".count)
        guard start.upperBound <= end else { return nil }
        return String(block[start.upperBound..<end])
    }
}
