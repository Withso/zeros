import Foundation
import ZerosCore

nonisolated struct NewSessionSnapshot: Sendable {
    var text: String
    var attachments: [DraftAttachment]
    var repository: String?
    var branch: String?
    var choice: AgentChoice?
    var waiting: [PendingMessage] = []
    var destination: ChatCacheKey?
    var receipt: String?
    var completedReceipt: String?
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
        let agent: String?
        let model: String?
        let effort: String?
        let speed: CloudPromptSpeed?
        let waiting: [Message]
        let destination: ChatCacheKey?
        let receipt: String?
        let completedReceipt: String?
    }

    @concurrent func load() async throws -> NewSessionSnapshot? {
        guard let read = try await cache.savedRead(name, in: .organization(owner.organizationID), of: owner.account)
        else { return nil }
        let record = try JSONDecoder().decode(Record.self, from: read.value)
        // Termination can leave the same message in this draft and in the session's durable queue.
        var transferred = Set<String>()
        if let chat = record.destination, chat.workspace == owner.workspace(chat.workspace.workspaceID) {
            let queue = try await cache.sendQueue(chat)
            transferred = Set(queue.entries.map(\.id) + queue.unsettled.map(\.id))
            if let delivered = queue.delivered { transferred.insert(delivered.id) }
        }
        var attachments: [DraftAttachment] = []
        for tile in record.tiles {
            if let message = tile.message, transferred.contains(message) { continue }
            attachments.append(await restore(tile))
        }
        var choice: AgentChoice?
        if let agent = record.agent, let model = record.model {
            choice = AgentChoice(agent: agent, model: model, effort: record.effort, speed: record.speed, permissionMode: "")
        }
        let waiting = record.waiting.filter { !transferred.contains($0.id) }.map(\.text)
        let completed = waiting.isEmpty && record.destination != nil ? record.receipt : record.completedReceipt
        let words = (waiting + [record.text]).filter { !$0.isEmpty }.joined(separator: "\n\n")
        return NewSessionSnapshot(text: words, attachments: attachments, repository: record.repository,
                                  branch: record.branch, choice: choice, completedReceipt: completed)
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
        let record = Record(text: draft.text, tiles: tiles, repository: draft.repository, branch: draft.branch,
                            agent: draft.choice?.agent, model: draft.choice?.model, effort: draft.choice?.effort,
                            speed: draft.choice?.speed, waiting: draft.waiting.map { Message(id: $0.id, text: $0.text) },
                            destination: draft.destination, receipt: draft.receipt,
                            completedReceipt: draft.completedReceipt)
        let change = SavedReadChange(name, in: .organization(owner.organizationID), value: try JSONEncoder().encode(record))
        try await cache.save([change], of: owner.account, at: Date())
        if keep != copied {
            try? await cache.attachments.pruneNewSessionFiles(keeping: keep, account: owner.account,
                                                            organizationID: owner.organizationID)
        }
        return keep
    }
}
