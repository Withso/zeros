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

    var stopID: UUID?
    var abandoned: Set<String>?
    var returnedFailure: String?
    var returnedDraft: WorkspaceProgress.DraftCopy?
    var progress: WorkspaceProgress?
    var starts: [NewSessionSnapshot] = []
    var sharedReceipts: Set<String> = []

    var fileIDs: Set<String> {
        Set(attachments.compactMap { $0.prepared?.id } + waiting.flatMap { $0.attachments.map(\.id) }).union(starts.flatMap(\.fileIDs))
            .union(waiting.flatMap { $0.sharedFiles.map(\.id) })
            .union(progress?.keptFiles?.map(\.id) ?? [])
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
        var sharedFiles: [ComposerItem]?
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
        var permission: String?
        let waiting: [Message]
        let destination: ChatCacheKey?
        let receipt: String?
        let completedReceipt: String?
        var legacyProjectID: String?
        var attempt: NewSessionProjectReceipt?
        var stopID: UUID?
        var abandoned: Set<String>?
        var returnedFailure: String?
        var returnedDraft: WorkspaceProgress.DraftCopy?
        var progress: WorkspaceProgress?
        var starts: [Record]?
        var sharedReceipts: Set<String>?
    }

    // Stop must survive process termination before even the next actor hop. The
    // ordinary ordered save consumes this copy, including any still-unsaved tiles.
    private struct Stop: Codable {
        let record: Record
        let files: [String: Data]
        var pendingShares: Set<String>?
    }

    private func encodePage(_ draft: NewSessionSnapshot, copied: Set<String>) throws -> Stop {
        var files = [String: Data]()
        var record = try encode(draft, copied: copied, files: &files)
        if !draft.starts.isEmpty {
            record.starts = try draft.starts.map { try encode($0, copied: copied, files: &files) }
        }
        return Stop(record: record, files: files)
    }

    func recordStop(_ draft: NewSessionSnapshot, copied: Set<String>) throws {
        var page = try encodePage(draft, copied: copied)
        // A Stop can precede the private file copy. The inbox still owns those bytes.
        page.pendingShares = Set(draft.starts.flatMap { $0.waiting.flatMap { $0.sharedFiles.map(\.id) } }).subtracting(copied)
        let data = try PropertyListEncoder().encode(page)
        try cache.attachments.recordStop(data, account: owner.account, organizationID: owner.organizationID)
    }

    func retireStop() throws {
        try cache.attachments.retireStop(account: owner.account, organizationID: owner.organizationID)
    }

    @concurrent func load() async throws -> NewSessionSnapshot? {
        try await cache.attachments.prepareNewSessionStops(account: owner.account, organizationID: owner.organizationID)
        let read = try await cache.savedRead(name, in: .organization(owner.organizationID), of: owner.account)
        var saved = try read.map { try JSONDecoder().decode(Record.self, from: $0.value) }
        // Even a start whose first save is waiting behind another draft must
        // survive. A matching generation means the ordered journal caught up.
        let bytes = try await cache.attachments.recordedStop(account: owner.account, organizationID: owner.organizationID)
        if let bytes {
            let stop = try PropertyListDecoder().decode(Stop.self, from: bytes)
            guard let id = stop.record.stopID, stop.record.starts?.contains(where: { $0.progress?.end == .stopping }) == true
            else { throw AttachmentFilesError.failed }
            if saved?.stopID != id {
                for (key, file) in stop.files {
                    try await cache.attachments.saveNewSessionFile(file, id: key, account: owner.account, organizationID: owner.organizationID)
                }
                if let pending = stop.pendingShares, !pending.isEmpty {
                    for start in stop.record.starts ?? [] {
                        for item in start.waiting.flatMap({ $0.sharedFiles ?? [] }) where pending.contains(item.id) {
                            try await copyShared(item, receipt: start.receipt)
                        }
                    }
                }
                saved = stop.record
            }
        }
        guard let record = saved else { return nil }
        var home = try await restore(record)
        if bytes != nil { home.needsCleanup = true }
        // Only a matching acknowledged receipt and destination prove ownership.
        // A key-only record still belongs to the legacy recovery screen.
        if !home.waiting.isEmpty, var attempt = home.attempt, attempt.keepingDraft != true, let chat = record.destination,
           let key = record.receipt, key == attempt.intent.key, attempt.workspace == chat.workspace,
           chat.workspace == owner.workspace(chat.workspace.workspaceID), !chat.chatID.isEmpty,
           attempt.intent.request?.organizationId == owner.organizationID, attempt.intent.request?.isValid == true {
            attempt.pinLegacyBody()
            var progress = WorkspaceProgress(chatID: chat.chatID, since: read?.savedAt ?? Date())
            progress.submitted = true
            progress.firstID = record.waiting.first?.id
            home.starts = [.init(text: home.text, attachments: home.attachments, waiting: home.waiting,
                                 destination: chat, receipt: key, attempt: attempt, progress: progress)]
            home.text = ""
            home.attachments = []
            home.waiting = []
            home.attempt = nil
            home.completedReceipt = key
            home.needsCleanup = true
        }
        var keys = Set(home.starts.compactMap(\.receipt))
        var chats = Set(home.starts.compactMap { $0.progress?.chatID })
        for start in record.starts ?? [] {
            // The destination already owns this draft. Even its old tile files may be gone.
            if start.progress?.committed == true { home.needsCleanup = true; continue }
            var saved = try await restore(start)
            if start.waiting.count != saved.waiting.count { saved.progress?.admitted = true; home.needsCleanup = true }
            guard let progress = saved.progress, chats.insert(progress.chatID).inserted, !progress.chatID.isEmpty,
                  let intent = saved.attempt?.intent, let key = intent.key, key == saved.receipt, keys.insert(key).inserted,
                  let request = intent.request, request.organizationId == owner.organizationID, request.isValid,
                  let body = intent.body, try JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: body) == request,
                  progress.created.map({ $0.id == saved.destination?.workspace.workspaceID &&
                      $0.organizationId == owner.organizationID && $0.creatorUserId == owner.account.accountID }) ?? true,
                  saved.destination == saved.attempt?.workspace.map({ ChatCacheKey(workspace: $0, chatID: progress.chatID) }),
                  saved.destination.map({ $0.workspace == owner.workspace($0.workspace.workspaceID) }) ?? true
            else { throw AttachmentFilesError.failed }
            home.starts.append(saved)
        }
        return home
    }

    private func restore(_ record: Record) async throws -> NewSessionSnapshot {
        let transferred = try await transferredIDs(in: record.destination, receipt: record.receipt,
                                                   waiting: record.waiting.map(\.id))
        var attachments: [DraftAttachment] = []
        var files: [String: [PromptAttachment]] = [:]
        for tile in record.tiles {
            if let message = tile.message, transferred.contains(message) { continue }
            let item = try await restore(tile)
            if record.attempt != nil && tile.message != nil && item.prepared == nil { throw AttachmentFilesError.failed }
            if let id = tile.message, let file = item.prepared { files[id, default: []].append(file) }
            else { attachments.append(item) }
        }
        var choice: AgentChoice?
        if let agent = record.agent, let model = record.model {
            choice = AgentChoice(agent: agent, model: model, effort: record.effort, speed: record.speed, permissionMode: record.permission ?? "")
        }
        let waiting = record.waiting.filter { !transferred.contains($0.id) }.map {
            PendingMessage(id: $0.id, text: $0.text, attachments: files[$0.id] ?? [], sharedFiles: $0.sharedFiles ?? [])
        }
        let completed = waiting.isEmpty && record.destination != nil ? record.receipt : record.completedReceipt
        return NewSessionSnapshot(text: record.text, attachments: attachments, repository: record.repository,
                                  branch: record.branch, start: record.start, otherStarts: record.otherStarts,
                                  choice: choice, waiting: waiting,
                                  destination: record.progress == nil ? nil : record.destination,
                                  receipt: record.progress == nil ? nil : record.receipt, completedReceipt: completed,
                                  needsCleanup: record.destination != nil, legacyProjectID: record.legacyProjectID,
                                  attempt: record.progress == nil && completed == record.attempt?.intent.key ? nil : record.attempt,
                                  stopID: record.stopID, abandoned: record.abandoned, returnedFailure: record.returnedFailure,
                                  returnedDraft: record.returnedDraft, progress: record.progress, sharedReceipts: record.sharedReceipts ?? [])
    }

    /// An organization switch can also interrupt a write after a prompt was transferred.
    @concurrent func recover(_ unsaved: NewSessionSnapshot) async throws -> NewSessionSnapshot {
        var next = unsaved
        next.starts = []
        for start in unsaved.starts {
            if start.progress?.committed == true { next.needsCleanup = true; continue }
            next.starts.append(try await recover(start))
        }
        guard unsaved.destination != nil else { return next }
        let ids = try await transferredIDs(in: unsaved.destination, receipt: unsaved.receipt,
                                           waiting: unsaved.waiting.map(\.id))
        next.waiting.removeAll { ids.contains($0.id) }
        if next.progress != nil {
            if next.waiting.count != unsaved.waiting.count { next.progress?.admitted = true }
            return next
        }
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

    private func restore(_ tile: Tile) async throws -> DraftAttachment {
        var next = DraftAttachment(id: tile.id, name: tile.name, state: .failed)
        switch tile.kind {
        case .tooLarge: next.state = .tooLarge
        case .unsupported: next.state = .unsupported
        case .failed: break
        case .text, .image:
            // A failed read must not turn a durable file reference into a disposable failed import.
            let bytes = try await cache.attachments.newSessionFile(tile.id, account: owner.account,
                                                                    organizationID: owner.organizationID)
            if tile.kind == .text, let text = String(data: bytes, encoding: .utf8) {
                next.state = .ready(PromptAttachment(id: tile.id, name: tile.name, content: .text(text)))
            } else if tile.kind == .image, let image = AttachmentImport.image(bytes, name: tile.name, id: tile.id) {
                next.preview = image.preview
                next.state = .ready(PromptAttachment(id: tile.id, name: tile.name, content: .image(bytes, mimeType: "image/jpeg")))
            } else { throw AttachmentFilesError.failed }
        }
        return next
    }

    private func copyShared(_ item: ComposerItem, receipt: String?) async throws {
        guard let inbox = cache.shared, let receipt else { throw AttachmentFilesError.failed }
        let file = try await inbox.file(item, sessionID: receipt)
        try await cache.attachments.saveSharedFile(file, id: item.id, account: owner.account,
                                                   organizationID: owner.organizationID)
    }

    @concurrent func save(_ draft: NewSessionSnapshot, copied: Set<String>) async throws -> Set<String> {
        let page = try encodePage(draft, copied: copied)
        for start in draft.starts {
            for item in start.waiting.flatMap(\.sharedFiles) where !copied.contains(item.id) {
                try await copyShared(item, receipt: start.receipt)
            }
        }
        for (id, bytes) in page.files {
            try await cache.attachments.saveNewSessionFile(bytes, id: id, account: owner.account, organizationID: owner.organizationID)
        }
        let keep = draft.fileIDs
        let change = SavedReadChange(name, in: .organization(owner.organizationID), value: try JSONEncoder().encode(page.record))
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

    private func encode(_ draft: NewSessionSnapshot, copied: Set<String>, files: inout [String: Data]) throws -> Record {
        var tiles: [Tile] = []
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
                if !copied.contains(item.id) { files[item.id] = bytes }
            } else {
                kind = item.state == .tooLarge ? .tooLarge : item.state == .unsupported ? .unsupported : .failed
            }
            tiles.append(Tile(id: item.id, name: item.name, kind: kind, message: message))
        }
        return Record(text: draft.text, tiles: tiles, repository: draft.repository, branch: draft.branch, start: draft.start,
                            otherStarts: draft.otherStarts,
                            agent: draft.choice?.agent, model: draft.choice?.model, effort: draft.choice?.effort,
                            speed: draft.choice?.speed, permission: draft.choice?.permissionMode,
                            waiting: draft.waiting.map {
                                Message(id: $0.id, text: $0.text, sharedFiles: $0.sharedFiles.isEmpty ? nil : $0.sharedFiles)
                            },
                            destination: draft.destination, receipt: draft.receipt,
                            completedReceipt: draft.completedReceipt, legacyProjectID: draft.legacyProjectID, attempt: draft.attempt,
                            stopID: draft.stopID, abandoned: draft.abandoned, returnedFailure: draft.returnedFailure,
                            returnedDraft: draft.returnedDraft, progress: draft.progress,
                            sharedReceipts: draft.sharedReceipts.isEmpty ? nil : draft.sharedReceipts)
    }
}
