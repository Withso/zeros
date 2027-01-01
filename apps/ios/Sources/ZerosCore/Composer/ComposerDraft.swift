import Foundation

/// A message you started and haven't sent: your words with their pills, and what you bring with them.
public struct ComposerDraft: Codable, Sendable, Equatable {
    /// How a saved one is written, for a later version of the app to go by.
    static let version = 1

    public var text: ComposerText
    public var items: [ComposerItem]
    /// When it last changed.
    public var changedAt: Date
    /// A wake belongs to this field until a send, even when all the words have been removed.
    public var wokeAt: Date?

    public init(text: ComposerText = ComposerText(), items: [ComposerItem] = [], changedAt: Date, wokeAt: Date? = nil) {
        self.text = text
        self.items = items
        self.changedAt = changedAt
        self.wokeAt = wokeAt
    }

    /// Nothing worth keeping: spaces and line breaks alone are no message, as on the Mac.
    public var isEmpty: Bool { text.isBlank && items.isEmpty }

    /// After a relaunch nothing is on its way: what was going up waits for its turn again, and what this iPhone no
    /// longer has can't go. What arrived stays. `files` are the ones the chat has here.
    public mutating func restored(files: Set<String>) {
        for index in items.indices {
            switch items[index].state {
            case .uploaded, .tooLarge, .notAllowed, .notFound: continue
            case .preparing, .waiting, .uploading, .failed: break
            }
            guard let file = items[index].file, files.contains(file) else {
                items[index].state = .notFound
                continue
            }
            if items[index].state != .failed { items[index].state = .waiting }
        }
    }

    private enum CodingKeys: String, CodingKey { case version, text, items, changedAt, wokeAt }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try container.decode(SavedText.self, forKey: .text).text
        items = try container.decodeIfPresent([Known<ComposerItem>].self, forKey: .items)?.compactMap(\.value) ?? []
        changedAt = try container.decode(Date.self, forKey: .changedAt)
        wokeAt = try container.decodeIfPresent(Date.self, forKey: .wokeAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(Self.version, forKey: .version)
        try container.encode(text, forKey: .text)
        try container.encode(items, forKey: .items)
        try container.encode(changedAt, forKey: .changedAt)
        try container.encodeIfPresent(wokeAt, forKey: .wokeAt)
    }

    /// Nil for a kind another version of the app knows and this one doesn't: it is left out, and the rest stays.
    private struct Known<Value: Decodable>: Decodable {
        let value: Value?

        init(from decoder: any Decoder) throws { value = try? Value(from: decoder) }
    }

    /// The words never depend on their pills: an unknown one goes with its own mark, so the others keep their places.
    private struct SavedText: Decodable {
        let string: String
        let pills: [Known<ComposerPill>]

        var text: ComposerText {
            var left = pills[...]
            // Scalar by scalar: an accent right behind a pill makes one character with its mark.
            let known = string.unicodeScalars.filter { scalar in
                guard ComposerText.mark.unicodeScalars.contains(scalar), let pill = left.popFirst() else { return true }
                return pill.value != nil
            }
            return ComposerText(String(known), pills: pills.compactMap(\.value))
        }
    }
}

/// Where unsent messages are kept. A save returns once it is written.
public protocol ComposerDraftJournal: Sendable {
    /// What an earlier launch left in the chat, with `restored` applied; nil for nothing.
    func draft(_ chat: ChatCacheKey) async throws -> ComposerDraft?
    /// An empty draft erases the saved one.
    func save(_ draft: ComposerDraft, for chat: ChatCacheKey) async throws
    /// The account's chats with an unsent message, so Home can say which workspaces have one.
    func drafts(of account: ChatCacheKey.Account) async throws -> [ChatCacheKey: ComposerDraft]
}

/// Holds the composer's files next to what it saves itself. Whatever ends access to one ends it to the other.
public protocol AttachmentJournal: Sendable {
    nonisolated var attachments: AttachmentFiles { get }
    /// What you shared from other apps; nil in a build without the share extension.
    nonisolated var shared: SharedInbox? { get }
}

/// Only the app itself has a folder in common with its extension.
extension AttachmentJournal {
    public nonisolated var shared: SharedInbox? { nil }
}

/// One small file for each chat, beside the files its message brings, so both go together when access ends.
extension AttachmentFiles: ComposerDraftJournal {
    /// The folder's name says nothing about its chat, so the draft does.
    struct SavedDraft: Codable {
        let chat: ChatCacheKey
        var draft: ComposerDraft
    }

    public func restored(_ items: [ComposerItem], in chat: ChatCacheKey) throws -> [ComposerItem] {
        var draft = ComposerDraft(items: items, changedAt: Date())
        draft.restored(files: try names(in: chat))
        return draft.items
    }

    public func draft(_ chat: ChatCacheKey) throws -> ComposerDraft? {
        let files = try names(in: chat)
        guard var draft = try savedDraft(in: folder(chat))?.draft else { return nil }
        draft.restored(files: files)
        return draft
    }

    public func save(_ draft: ComposerDraft, for chat: ChatCacheKey) throws {
        guard !draft.isEmpty || draft.wokeAt != nil else {
            try admit(chat.workspace)
            return try Self.remove(folder(chat).appending(path: Self.draftName))
        }
        let bytes = try JSONEncoder().encode(SavedDraft(chat: chat, draft: draft))
        try put(Self.draftName, in: chat) { try Self.create($0).write(contentsOf: bytes) }
    }

    public func drafts(of account: ChatCacheKey.Account) throws -> [ChatCacheKey: ComposerDraft] {
        var drafts: [ChatCacheKey: ComposerDraft] = [:]
        for folder in try chatFolders(of: account) {
            // One that can't be read never hides the others.
            guard var saved = try? savedDraft(in: folder), let files = try? names(in: saved.chat) else { continue }
            saved.draft.restored(files: files)
            if !saved.draft.isEmpty { drafts[saved.chat] = saved.draft }
        }
        return drafts
    }

    /// Nil when the chat has none; throws when it has one that can't be read.
    func savedDraft(in folder: URL) throws -> SavedDraft? {
        let file: AttachmentFile
        do {
            file = try AttachmentFile(folder.appending(path: Self.draftName))
        } catch AttachmentFilesError.notFound {
            return nil
        }
        var saved = try JSONDecoder().decode(SavedDraft.self, from: file.read(at: 0, count: file.size))
        // The chat can have both the source and its bytes while the last successful draft
        // still holds the preparing tile. Sweep reads this same record before pruning.
        for index in saved.draft.items.indices {
            let tile = saved.draft.items[index]
            guard tile.state == .preparing, tile.file == nil, Self.isID(tile.id) else { continue }
            let url = folder.appending(path: tile.id)
            guard let source = try? AttachmentFile(url.appendingPathExtension("source")),
                  let ready = try? JSONDecoder().decode(ComposerItem.self, from: source.read(at: 0, count: source.size)),
                  ready.id == tile.id, ready.file == tile.id, ready.state == .waiting,
                  ready.kind == .photo || ready.kind == .file,
                  (try? AttachmentFile(url).size) == ready.size else { continue }
            saved.draft.items[index] = ready
        }
        return saved
    }
}
