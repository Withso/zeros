import Foundation
import ZerosCore

/// What a tile shows, worked out from its item alone: a small picture that says nothing, or a wide tile with a name and
/// one or two words.
nonisolated struct ComposerTileFace: Equatable {
    /// From here on a percent is more than a megabyte, so the megabytes count up faster.
    static let bigFile = 100_000_000

    enum Status: Equatable {
        case ready
        /// Being read or copied on this iPhone, only for a moment.
        case preparing
        /// The same on a page where something moves already: a clock that stands still.
        case preparingStill
        /// Waits only for its turn, which needs no words.
        case turn
        case sending(words: String, share: Double)
        case waits(String)
        case wrong(String)
    }

    /// What stands before the name of a wide tile.
    enum Lead: Equatable {
        case picture
        case kind(ComposerFileKind)
        case symbol(String)
    }

    let name: String
    /// The size, the lines or the kind of thing.
    let detail: String
    /// A video's or a recording's, "0:14".
    let length: String?
    let status: Status
    let lead: Lead
    /// Only the picture, without a name.
    let isPicture: Bool
    let isVideo: Bool
    let canOpen: Bool
    let canRetry: Bool
    /// A tap says why it can't be sent.
    let explains: Bool
    /// Without it there is no ×.
    var canRemove = true

    /// `hasPicture`: one can be made of it, or that isn't known yet.
    init(_ item: ComposerItem, waitsFor: AttachmentUpdate.Wait? = nil, hasPicture: Bool, seconds: Double? = nil) {
        name = item.title
        detail = item.detail
        length = seconds.map(Self.clock)
        isVideo = item.isVideo
        canOpen = item.canOpen
        canRetry = item.state == .failed
        explains = item.state == .notAllowed
        let status = Self.status(item, waitsFor: waitsFor)
        self.status = status
        let isBig = if case .uploading = item.state { item.size >= Self.bigFile } else { false }
        isPicture = hasPicture && [.photo, .video].contains(item.kind) && !isBig && !status.needsWords
        lead = switch item.kind {
        case .photo where hasPicture: .picture
        case .photo, .video, .file: .kind(ComposerFileKind(name: item.name, isRefused: item.state == .notAllowed))
        case .pastedText, .quote: .symbol("lucide-text-quote")
        case .chat: .symbol("lucide-message-square")
        case .comment: .symbol("lucide-message-circle")
        }
    }

    /// The wide tile's second line. Empty where a symbol stands for it.
    var words: String {
        switch status {
        case .ready: [length, detail].compactMap(\.self).joined(separator: ", ")
        case .preparing, .preparingStill, .turn: ""
        case .sending(let words, _), .waits(let words), .wrong(let words): words
        }
    }

    /// What VoiceOver says for the name: without its ending, which it would spell.
    var spokenName: String {
        guard case .symbol = lead else {
            let stem = (name as NSString).deletingPathExtension
            return stem.isEmpty ? name : stem
        }
        return name
    }

    var spokenWords: String {
        let kind: String? = if case .kind(let kind) = lead { kind.letters } else { nil }
        let state = switch status {
        case .preparing, .preparingStill: String(localized: "Being made ready")
        case .turn: String(localized: "Waits for its turn")
        case .ready where isPicture: length ?? ""
        case .ready, .sending, .waits, .wrong: words
        }
        return [isPicture ? nil : kind, state].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", ")
    }

    private static func status(_ item: ComposerItem, waitsFor: AttachmentUpdate.Wait?) -> Status {
        switch item.state {
        case .preparing: .preparing
        case .waiting:
            switch waitsFor {
            case nil: .turn
            case .connection: .waits(String(localized: "Waits for connection"))
            case .workspace: .waits(String(localized: "Waits for the workspace"))
            }
        case .uploading(let sent): sending(sent, of: item.size)
        case .uploaded: .ready
        case .failed: .wrong(String(localized: "Couldn’t upload"))
        case .tooLarge: .wrong(String(localized: "Too large"))
        case .notAllowed: .wrong(String(localized: "Not allowed"))
        case .notFound: .wrong(String(localized: "Not found"))
        }
    }

    private static func sending(_ sent: Int, of size: Int) -> Status {
        let share = size > 0 ? min(1, Double(sent) / Double(size)) : 1
        guard size >= bigFile else {
            let percent = share.formatted(.percent.precision(.fractionLength(0)).rounded(rule: .down))
            return .sending(words: percent, share: share)
        }
        func megabytes(_ bytes: Int) -> Int { (bytes + 500_000) / 1_000_000 }
        return .sending(words: String(localized: "\(megabytes(sent)) of \(megabytes(size)) MB"), share: share)
    }

    private static func clock(_ seconds: Double) -> String {
        Duration.seconds(seconds.rounded())
            .formatted(.time(pattern: seconds < 3599.5 ? .minuteSecond : .hourMinuteSecond))
    }
}

nonisolated extension ComposerTileFace {
    /// A photo or a text file of a session or a chat that isn't made yet. `moves`: nothing else moves on the page.
    init(_ file: DraftAttachment, moves: Bool = true, canRemove: Bool = true) {
        let status: Status = switch file.state {
        case .preparing: moves ? .preparing : .preparingStill
        case .ready: .ready
        case .tooLarge: .wrong(String(localized: "Too large"))
        case .unsupported: .wrong(String(localized: "Not allowed"))
        case .wontFit, .failed: .wrong(String(localized: "Won’t be sent"))
        }
        let hasPicture = file.preview != nil || file.state == .preparing
        name = file.name
        detail = file.prepared.map { ByteCountFormatter.string(fromByteCount: Int64($0.size), countStyle: .file) } ?? ""
        length = nil
        self.status = status
        lead = hasPicture ? .picture : .kind(ComposerFileKind(name: file.name))
        isPicture = hasPicture && !status.needsWords
        isVideo = false
        canOpen = false
        canRetry = false
        explains = false
        self.canRemove = canRemove
    }

    /// The chat that a new one goes on from.
    init(chat title: String, throughAnswer: Bool) {
        name = title
        detail = throughAnswer ? String(localized: "Up to this answer") : String(localized: "Chat")
        length = nil
        status = .ready
        lead = .symbol("lucide-message-square")
        isPicture = false
        isVideo = false
        canOpen = false
        canRetry = false
        explains = false
    }
}

nonisolated extension ComposerTileFace.Status {
    /// A picture gets wide to say it.
    var needsWords: Bool {
        switch self {
        case .waits, .wrong: true
        case .ready, .preparing, .preparingStill, .turn, .sending: false
        }
    }
}

/// The letters and the colour that stand for a kind of file, as in the Mac's list of files.
nonisolated struct ComposerFileKind: Equatable {
    let letters: String
    /// A colour of the app's.
    let color: String

    init(name: String, isRefused: Bool = false) {
        let ending = (name as NSString).pathExtension.lowercased()
        letters = switch ending {
        case "xlsx", "xls": "X"
        case "docx", "doc": "W"
        case "pptx", "ppt": "P"
        case "key": "K"
        case "fig": "F"
        case "swift": "S"
        case "ts", "tsx": "TS"
        case "json": "{}"
        case "sketch": "SK"
        default: (1...4).contains(ending.count) ? ending.uppercased() : "·"
        }
        color = switch ending {
        case _ where isRefused: "fg3"
        case "pdf": "red-text"
        case "xlsx", "xls", "csv": "green-text"
        case "docx", "doc", "key", "ts", "tsx": "accent-text"
        case "pptx", "ppt", "swift", "m4a", "mp3", "wav": "orange-text"
        case "mov", "mp4", "m4v", "fig", "svg", "png", "jpg", "jpeg", "heic", "gif", "webp": "violet-text"
        case "json", "sketch": "yellow-text"
        default: "fg2"
        }
    }
}

nonisolated extension ComposerItem {
    /// Its name for you: a pasted text's own is made from the time, for the agent.
    var title: String { label ?? (kind == .pastedText ? String(localized: "Pasted text") : name) }

    /// Agents can't watch it, so it can be turned into pictures.
    var isVideo: Bool { kind == .video || mimeType.hasPrefix("video/") }

    /// A quote can still jump to its answer without a local preview.
    var canOpen: Bool { (file != nil || quote != nil) && state != .preparing && !staysBehind }
}

/// Where the tiles stand: side by side, and the row scrolled to its end.
enum ComposerTileRow {
    /// Before the first and behind the last.
    static let margin: CGFloat = 12

    /// From the row's left edge to a tile's; nil for one that is out of sight then.
    static func left(of index: Int, widths: [CGFloat], in row: CGFloat) -> CGFloat? {
        let before = widths[..<index].reduce(margin) { $0 + $1 + ComposerSize.tileGap }
        let whole = widths.reduce(margin * 2) { $0 + $1 } + ComposerSize.tileGap * CGFloat(widths.count - 1)
        let left = before - max(0, whole - row)
        return left >= 0 && left + widths[index] <= row ? left : nil
    }
}
