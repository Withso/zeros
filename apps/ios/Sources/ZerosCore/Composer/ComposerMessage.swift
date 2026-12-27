import Foundation

/// A composed message as the server takes it, the same as from the Mac: the words for the agent, each file by its path
/// in the workspace, and the message piece by piece, so every device draws its pills and tiles again.
public struct ComposerMessage: Sendable {
    /// What the agent reads, without space at its ends. Also what shows wherever pills can't be drawn.
    public let text: String
    public let attachments: [PromptAttachment]
    /// Nil for a message of plain words, which is sent as it always was.
    let segments: [CloudPromptSegment]?

    /// Takes the items that are in the workspace, in order. Whether the message has to wait for the others is the
    /// composer's to say.
    public init(_ text: ComposerText, items: [ComposerItem]) {
        self.text = text.sent.trimmingCharacters(in: .whitespacesAndNewlines)
        let placed = items.compactMap { item in item.reference.map { (reference: $0, group: item.group) } }
        attachments = placed.map(\.reference)
        let plain = text.pills.isEmpty && placed.isEmpty
        segments = plain ? nil : Self.tiles(placed) + Self.words(text, after: placed.count)
    }

    public var isEmpty: Bool { text.isEmpty && attachments.isEmpty }

    public var prompt: [CloudPromptContent] { PromptAttachment.prompt(text: text, attachments: attachments) }

    public var bubble: CloudPromptBubble? {
        PromptAttachment.bubble(text: text, attachments: attachments, segments: segments)
    }

    /// Whether it fits in one request, with room for the request's other fields. Measured on the message as it is sent:
    /// the words go up to four times, for the agent, to try again, to show and in pieces.
    public var fits: Bool {
        struct Body: Encodable {
            let prompt: [CloudPromptContent]
            let bubble: CloudPromptBubble?
        }
        guard attachments.count <= PromptAttachment.maxCount,
              let body = try? JSONEncoder().encode(Body(prompt: prompt, bubble: bubble)) else { return false }
        return body.count + PromptAttachment.requestReserve <= PromptAttachment.maxRequestBytes
    }

    /// The server's limits for the pieces.
    private static let maxSegments = 512, maxLabel = 1024, maxPath = 2048

    /// The tiles, which stand above the words here and before them on the Mac. As there, a space follows each file, and
    /// only files right after each other share a group.
    private static func tiles(_ placed: [(reference: PromptAttachment, group: CloudPromptSegmentGroupName?)])
        -> [CloudPromptSegment] {
        func group(_ index: Int) -> CloudPromptSegmentGroupName? {
            guard placed.indices.contains(index), let group = placed[index].group,
                  (1...160).contains(group.id.utf16.count), (1...512).contains(group.name.utf16.count) else { return nil }
            return group
        }
        return placed.indices.flatMap { index -> [CloudPromptSegment] in
            let entry = placed[index].reference.entry
            guard let own = group(index) else { return [.attachment(entry, group: nil), .text(" ")] }
            let continues = group(index + 1)?.id == own.id
            // A file whose group stayed behind stands for itself.
            let shared = continues || group(index - 1)?.id == own.id
            return [.attachment(entry, group: shared ? CloudPromptSegmentGroup(id: own.id, name: own.name) : nil)]
                + (continues ? [] : [.text(" ")])
        }
    }

    /// The words and pills in order, with the space at their ends, as on the Mac. A command, a skill and a pull request
    /// are words on the wire; each gets a piece of its own, which is how it is found again.
    private static func words(_ text: ComposerText, after tiles: Int) -> [CloudPromptSegment] {
        var segments: [CloudPromptSegment] = []
        var words = ""
        func flush() {
            if !words.isEmpty { segments.append(.text(words)) }
            words = ""
        }
        for part in text.parts {
            switch part {
            case .words(let written): words += written
            case .pill(let pill):
                // Past the server's limits a pill goes as the words it stands for. The agent reads the same.
                guard let piece = piece(pill), tiles * 2 + segments.count + 3 <= maxSegments else {
                    words += pill.sent
                    continue
                }
                flush()
                segments.append(piece)
            }
        }
        flush()
        return segments
    }

    private static func piece(_ pill: ComposerPill) -> CloudPromptSegment? {
        let kind: CloudPromptMentionKind
        switch pill.kind {
        case .file: kind = .file
        case .folder: kind = .folder
        case .command, .skill, .pullRequest: return .text(pill.sent)
        }
        guard pill.label.utf16.count <= maxLabel, pill.value.utf16.count <= maxPath else { return nil }
        return .mention(label: pill.label, path: pill.value, kind: kind)
    }

    /// A saved message back as you wrote it, so a queued one can be edited. `skills`: the names of the skills this chat
    /// knows, because on the wire a skill looks like a command. `inline`: photos and files an earlier version put into
    /// the request itself, which still have to go to the workspace.
    public static func recover(_ request: CloudPromptRequest, skills: Set<String> = [])
        -> (text: ComposerText, items: [ComposerItem], inline: [PromptAttachment]) {
        let saved = PromptAttachment.recover(request)
        let segments = request.bubble?.segments ?? []
        var parts: [ComposerText.Part] = []
        var groups: [String: CloudPromptSegmentGroupName] = [:]
        var afterTile = false
        for segment in segments {
            switch segment {
            case .attachment(let entry, let group):
                if let id = entry.attachmentId, let group {
                    groups[id] = CloudPromptSegmentGroupName(id: group.id, name: group.name)
                }
                afterTile = true
                continue
            case .mention(_, let path, .file): parts.append(.pill(ComposerPill(kind: .file, value: path)))
            case .mention(_, let path, .folder): parts.append(.pill(ComposerPill(kind: .folder, value: path)))
            case .mention(_, _, .selection): parts.append(.words("@selection"))
            case .text(let words):
                if let pill = pill(words, skills: skills) {
                    parts.append(.pill(pill))
                } else {
                    // The space behind a tile is the tile's.
                    let own = afterTile && words.unicodeScalars.first == " " ? 1 : 0
                    parts.append(.words(String(words.unicodeScalars.dropFirst(own))))
                }
            }
            afterTile = false
        }
        return (ComposerText(segments.isEmpty ? [.words(saved.text)] : parts),
                saved.attachments.compactMap { ComposerItem($0, group: groups[$0.id]) },
                saved.attachments.filter { if case .reference = $0.content { false } else { true } })
    }

    /// A piece that is nothing but a command, a skill or a pull request.
    private static func pill(_ words: String, skills: Set<String>) -> ComposerPill? {
        let name = String(words.dropFirst())
        guard !name.isEmpty else { return nil }
        if words.hasPrefix("#"), name.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }) {
            return ComposerPill(kind: .pullRequest, value: name)
        }
        guard words.hasPrefix("/"), !name.contains(where: { $0.isWhitespace || $0 == "/" }) else { return nil }
        return ComposerPill(kind: skills.contains(name) ? .skill : .command, value: name)
    }
}

extension ComposerItem {
    /// The item as a message names it. Nil until it is in the workspace.
    fileprivate var reference: PromptAttachment? {
        guard case .uploaded(let path, let absolutePath) = state else { return nil }
        let sent: CloudPromptAttachmentKind = switch kind {
        case .pastedText, .chat, .quote, .comment: .text
        case .photo, .video, .file: mimeType.hasPrefix("image/") ? .image : .file
        }
        return PromptAttachment(id: id, name: name, content: .reference(path: path, absolutePath: absolutePath,
                                                                        mimeType: mimeType, size: size, kind: sent))
    }

    /// A file a saved message names, as a tile again. Only its size is known by then, so that is what the tile says.
    public init?(_ attachment: PromptAttachment, group: CloudPromptSegmentGroupName? = nil) {
        guard case .reference(let path, let absolutePath, let mimeType, let size, let sent) = attachment.content
        else { return nil }
        let kind: Kind = switch sent {
        case .image: .photo
        case .file: mimeType.hasPrefix("video/") ? .video : .file
        case .text: Self.kind(ofText: attachment.name)
        }
        self.init(id: attachment.id, kind: kind, name: attachment.name,
                  detail: ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file), mimeType: mimeType,
                  size: size, group: group, state: .uploaded(path: path, absolutePath: absolutePath))
    }

    /// What a text the app wrote holds. The message doesn't say it, but this app and the Mac give each kind its own name.
    fileprivate static func kind(ofText name: String) -> Kind {
        if name.hasPrefix("Pasted text ") { return .pastedText }
        if name.hasPrefix("chat-selection-") || name.hasPrefix("chat-reply-") { return .quote }
        if name.contains(/^pr[0-9]+-.+\.md$/) { return .comment }
        return [".concise.txt", ".full.txt"].contains(where: name.hasSuffix) ? .chat : .file
    }
}
