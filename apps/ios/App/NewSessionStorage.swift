import Foundation
import ZerosCore

nonisolated struct NewSessionSnapshot: Sendable {
    var text: String
    var attachments: [DraftAttachment]
    var repository: String?
    var branch: String?
    var start: NewSessionStart?
    var otherStarts: [NewSessionStart]?
    var choice: AgentChoice?
    var waiting: [PendingMessage] = []
    var destination: ChatCacheKey?
    var receipt: String?
    var completedReceipt: String?
    var needsCleanup = false
    var legacyProjectID: String?
    var attempt: NewSessionProjectReceipt?

    var fileIDs: Set<String> {
        Set(attachments.compactMap { $0.prepared?.id } + waiting.flatMap { $0.attachments.map(\.id) })
    }
}

/// The same cache owns the file copies and the organization record. Only ids and names enter the database.
nonisolated struct NewSessionStorage: Sendable {
    let cache: any AppCache
    let owner: OrganizationKey
    private let name = "newSession.v1"

    private struct Tile: Codable {
        enum Kind: String, Codable { case image, text, failed, tooLarge, unsupported }
        let id: String
        let name: String
        let kind: Kind
        let message: String?
    }

    private struct Message: Codable {
        let id: String
        let text: String
    }

    private struct Record: Codable {
        let text: String
        let tiles: [Tile]
        let repository: String?
        let branch: String?
        let start: NewSessionStart?
        let otherStarts: [NewSessionStart]?
        let agent: String?
        let model: String?
        let effort: String?
        let speed: CloudPromptSpeed?
        let waiting: [Message]
        let destination: ChatCacheKey?
        let receipt: String?
        let completedReceipt: String?
        var legacyProjectID: String?
        var attempt: NewSessionProjectReceipt?
    }

    @concurrent func load() async throws -> NewSessionSnapshot? {
        guard let read = try await cache.savedRead(name, in: .organization(owner.organizationID), of: owner.account)
        else { return nil }
        let record = try JSONDecoder().decode(Record.self, from: read.value)
        let transferred = try await transferredIDs(in: record.destination, receipt: record.receipt,
                                                   waiting: record.waiting.map(\.id))
        var attachments: [DraftAttachment] = []
        var files: [String: [PromptAttachment]] = [:]
        for tile in record.tiles {
            if let message = tile.message, transferred.contains(message) { continue }
            let item = await restore(tile)
            if record.attempt != nil && tile.message != nil && item.prepared == nil { throw AttachmentFilesError.failed }
            if let id = tile.message, let file = item.prepared { files[id, default: []].append(file) }
            else { attachments.append(item) }
        }
        var choice: AgentChoice?
        if let agent = record.agent, let model = record.model {
            choice = AgentChoice(agent: agent, model: model, effort: record.effort, speed: record.speed, permissionMode: "")
        }
        let waiting = record.waiting.filter { !transferred.contains($0.id) }.map {
            PendingMessage(id: $0.id, text: $0.text, attachments: files[$0.id] ?? [])
        }
        let completed = waiting.isEmpty && record.destination != nil ? record.receipt : record.completedReceipt
        return NewSessionSnapshot(text: record.text, attachments: attachments, repository: record.repository,
                                  branch: record.branch, start: record.start, otherStarts: record.otherStarts,
                                  choice: choice, waiting: waiting, completedReceipt: completed,
                                  needsCleanup: record.destination != nil, legacyProjectID: record.legacyProjectID,
                                  attempt: completed == record.attempt?.intent.key ? nil : record.attempt)
    }

    /// An organization switch can also interrupt a write after a prompt was transferred.
    @concurrent func recover(_ unsaved: NewSessionSnapshot) async throws -> NewSessionSnapshot {
        guard unsaved.destination != nil else { return unsaved }
        let ids = try await transferredIDs(in: unsaved.destination, receipt: unsaved.receipt,
                                           waiting: unsaved.waiting.map(\.id))
        var next = unsaved
        next.waiting.removeAll { ids.contains($0.id) }
        if next.waiting.isEmpty { next.completedReceipt = next.receipt; next.attempt = nil }
        next.receipt = nil
        next.destination = nil
        next.needsCleanup = true
        return next
    }

    private func transferredIDs(in destination: ChatCacheKey?, receipt: String?, waiting: [String]) async throws -> Set<String> {
        guard let chat = destination, chat.workspace == owner.workspace(chat.workspace.workspaceID) else { return [] }
        var ids = Set<String>()
        if let receipt, let saved = try await cache.savedRead("newSession.sent.v1", in: .organization(owner.organizationID),
                                                             of: owner.account) {
            ids = try JSONDecoder().decode([String: Set<String>].self, from: saved.value)[receipt] ?? []
        }
        // Older records can predate the durable transfer marker.
        if waiting.contains(where: { !ids.contains($0) }) {
            let queue = try await cache.sendQueue(chat)
            ids.formUnion(queue.entries.map(\.id) + queue.unsettled.map(\.id))
            if let delivered = queue.delivered { ids.insert(delivered.id) }
        }
        return ids
    }

    private func restore(_ tile: Tile) async -> DraftAttachment {
        var next = DraftAttachment(id: tile.id, name: tile.name, state: .failed)
        switch tile.kind {
        case .tooLarge: next.state = .tooLarge
        case .unsupported: next.state = .unsupported
        case .failed: break
        case .text, .image:
            guard let bytes = try? await cache.attachments.newSessionFile(tile.id, account: owner.account,
                                                                         organizationID: owner.organizationID) else { break }
            if tile.kind == .text, let text = String(data: bytes, encoding: .utf8) {
                next.state = .ready(PromptAttachment(id: tile.id, name: tile.name, content: .text(text)))
            } else if tile.kind == .image, let image = AttachmentImport.image(bytes, name: tile.name, id: tile.id) {
                next.preview = image.preview
                next.state = .ready(PromptAttachment(id: tile.id, name: tile.name, content: .image(bytes, mimeType: "image/jpeg")))
            }
        }
        return next
    }

    @concurrent func save(_ draft: NewSessionSnapshot, copied: Set<String>) async throws -> Set<String> {
        var tiles: [Tile] = []
        var keep = Set<String>()
        var inputs = [(DraftAttachment, String?)]()
        for message in draft.waiting {
            for file in message.attachments {
                inputs.append((DraftAttachment(id: file.id, name: file.name, state: .ready(file)), message.id))
            }
        }
        inputs += draft.attachments.map { ($0, nil) }
        for (item, message) in inputs {
            let kind: Tile.Kind
            if let file = item.prepared {
                let bytes: Data
                switch file.content {
                case .image(let data, _): kind = .image; bytes = data
                case .text(let words): kind = .text; bytes = Data(words.utf8)
                case .reference: throw AttachmentFilesError.failed
                }
                if !copied.contains(item.id) {
                    try await cache.attachments.saveNewSessionFile(bytes, id: item.id, account: owner.account,
                                                                  organizationID: owner.organizationID)
                }
                keep.insert(item.id)
            } else {
                kind = item.state == .tooLarge ? .tooLarge : item.state == .unsupported ? .unsupported : .failed
            }
            tiles.append(Tile(id: item.id, name: item.name, kind: kind, message: message))
        }
        let record = Record(text: draft.text, tiles: tiles, repository: draft.repository, branch: draft.branch, start: draft.start,
                            otherStarts: draft.otherStarts,
                            agent: draft.choice?.agent, model: draft.choice?.model, effort: draft.choice?.effort,
                            speed: draft.choice?.speed, waiting: draft.waiting.map { Message(id: $0.id, text: $0.text) },
                            destination: draft.destination, receipt: draft.receipt,
                            completedReceipt: draft.completedReceipt, legacyProjectID: draft.legacyProjectID, attempt: draft.attempt)
        let change = SavedReadChange(name, in: .organization(owner.organizationID), value: try JSONEncoder().encode(record))
        #if DEBUG
        if NewSessionTyping.enabled { await NewSessionTyping.shared?.beforeWrite(owner) }
        #endif
        try await cache.save([change], of: owner.account, at: Date())
        if keep != copied || draft.needsCleanup {
            try? await cache.attachments.pruneNewSessionFiles(keeping: keep, account: owner.account,
                                                            organizationID: owner.organizationID)
        }
        return keep
    }
}
