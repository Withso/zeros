import Foundation
import Observation
import ZerosCore

nonisolated struct NewChatContext: Codable, Equatable, Sendable {
    let title: String
    let preamble: SessionSideChat.Preamble
    let answer: String?
    /// Only while earlier pages are missing. Freeze any live rows ahead of the saved history at the tap.
    struct History: Codable, Equatable, Sendable {
        let source: ChatCacheKey
        let generation: UUID
        let revision: Int
        let count: Int
        let cutoff: Int
        let overrides: [Int: CloudIndexedMessage]
        let showsNotes: Bool

        func matches(_ read: ChatCacheRead) -> Bool {
            read.key == source && read.generation == generation && read.snapshot?.revision == revision
                && read.snapshot?.messageCount == count
        }
    }

    var history: History?
    var throughAnswer: Bool { answer != nil }
}

private nonisolated struct NewChatRecord: Codable, Sendable {
    let text: ComposerText
    let context: NewChatContext?
    var choice: AgentChoice?
    var chatID: String?
    var messageID: String?
}

private nonisolated struct NewChatFile: Codable, Sendable {
    let id: String
    let name: String
    let image: Data?
    let text: String?
    let preview: Data?

    init(_ tile: DraftAttachment) {
        id = tile.id
        name = tile.name
        preview = tile.preview
        if case .image(let data, _) = tile.prepared?.content { image = data } else { image = nil }
        if case .text(let words) = tile.prepared?.content { text = words } else { text = nil }
    }

    var tile: DraftAttachment {
        var tile = DraftAttachment(id: id, name: name, state: .failed, preview: preview)
        if let image {
            tile.state = .ready(PromptAttachment(id: id, name: name, content: .image(image, mimeType: "image/jpeg")))
        } else if let text {
            tile.state = .ready(PromptAttachment(id: id, name: name, content: .text(text)))
        }
        return tile
    }
}

private extension AgentChoice {
    /// Speed belongs to the conversation that selected it, including an unsent draft.
    var forNextChat: Self {
        var next = self
        next.speed = nil
        return next
    }
}

@MainActor @Observable
final class NewChatDraft: AttachmentComposer {
    let workspace: ChatCacheKey.Workspace
    private let cache: any AppCache
    private(set) var loaded = false
    private(set) var sending = false
    private(set) var problem = false
    private(set) var tooLarge = false
    private var stopCount: String?
    private var stopRead: UUID?
    func ready(in model: SessionModel) -> Bool {
        guard valid, loaded, !sending, hasDraft, context?.history == nil, model.workspace == workspace, model.canStartChat,
              attachments.allSatisfy({ $0.ready != nil }) else { return false }
        // The sender compares this count before a wake or upload. Never take a later count as the one at the tap.
        return !model.scope.chats.online || stopRead == nil || (!model.isAsleep && attachments.isEmpty)
    }

    var canEvict: Bool {
        editor == nil && !sending && !problem && reading == nil && writing == nil && !dirty
            && !attachments.contains { $0.state == .preparing }
    }
    private(set) var valid = true
    private(set) var generation = UUID()
    var text = ComposerText() { didSet { if oldValue != text { changed() } } }
    var selection = NSRange()
    var editor: UUID?
    var attachments: [DraftAttachment] = [] { didSet { if attachments != oldValue { changed(files: true) } } }
    var context: NewChatContext? { didSet { if oldValue != context { changed() } } }
    private(set) var choice: AgentChoice?
    private var workspaceChoice: AgentChoice?
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var writing: Task<Void, Never>?
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var filesChanged = false
    @ObservationIgnored private var resetting = false

    init(workspace: ChatCacheKey.Workspace, cache: any AppCache) {
        self.workspace = workspace
        self.cache = cache
    }

    var composedText: String { text.sent }
    var hasDraft: Bool { !text.isBlank || !attachments.isEmpty }
    var preview: String { text.isBlank ? attachments.first?.name ?? "" : text.copied }
    private var scope: SavedReadScope { .workspace(organizationID: workspace.organizationID, workspaceID: workspace.workspaceID) }

    /// This reads receipts over HTTPS. No chat, bridge or wake is requested.
    func readStopCount(_ model: SessionModel) async {
        let token = UUID()
        stopRead = token
        defer { if stopRead == token { stopRead = nil } }
        guard valid, model.canStartChat, workspace == model.workspace, model.scope.chats.online else { return }
        let key = ChatCacheKey(workspace: workspace, chatID: generation.uuidString.lowercased())
        let query = CloudPromptListQuery(chatId: key.chatID, limit: 1, includePayload: .omitted)
        guard let page = try? await model.store.transport.prompts(key, query: query),
              !Task.isCancelled, valid, stopRead == token, key.chatID == generation.uuidString.lowercased(), !sending else { return }
        stopCount = page.stopCount
    }

    func load() async {
        guard valid, !loaded else { return }
        if let reading { return await reading.value }
        let task = Task { [self] in
            defer { reading = nil }
            do {
                let owner = workspace.account
                let saved = try await cache.savedRead("newChat.v1", in: scope, of: owner)
                let files = try await cache.savedRead("newChat.files.v1", in: scope, of: owner)
                let pick = try await cache.savedRead("newChat.choice.v1", in: scope, of: owner)
                let restored = try await Self.restore(files?.value)
                guard valid else { return }
                let previous = try pick.map { try JSONDecoder().decode(AgentChoice.self, from: $0.value).forNextChat }
                if workspaceChoice == nil { workspaceChoice = previous }
                if let saved {
                    let record = try JSONDecoder().decode(NewChatRecord.self, from: saved.value)
                    choice = record.choice ?? previous
                    text = record.text
                    selection = NSRange(location: text.string.utf16.count, length: 0)
                    context = record.context
                    attachments = restored
                    refit()
                }
                if choice == nil { choice = workspaceChoice }
                loaded = true
                problem = false
                if dirty { changed() }
            } catch { problem = true }
        }
        reading = task
        await task.value
    }

    @concurrent private nonisolated static func restore(_ data: Data?) async throws -> [DraftAttachment] {
        guard let data else { return [] }
        return try JSONDecoder().decode([NewChatFile].self, from: data).map(\.tile)
    }

    /// A choice in a different conversation only seeds the next empty field.
    func rememberWorkspaceChoice(_ pick: AgentChoice) {
        guard valid, !sending else { return }
        workspaceChoice = pick.forNextChat
        if !loaded {
            dirty = true
            Task { await load() }
        } else {
            if !hasDraft, editor == nil { choice = workspaceChoice }
            changed()
        }
    }

    func seed(_ pick: AgentChoice?) {
        guard valid, loaded, !sending, choice == nil, let pick, !pick.agent.isEmpty else { return }
        choice = pick
        if hasDraft { changed() }
    }

    func remember(_ pick: AgentChoice) {
        guard valid, !sending else { return }
        rememberWorkspaceChoice(pick)
        choice = pick
    }

    func invalidate() {
        valid = false
        stopRead = nil
        reading?.cancel()
    }

    func discard() {
        guard loaded, valid, !sending else { return }
        clear()
        changed(files: true)
    }

    private func clear() {
        resetting = true
        generation = UUID()
        stopRead = nil
        stopCount = nil
        tooLarge = false
        text = ComposerText()
        selection = NSRange()
        attachments = []
        context = nil
        choice = workspaceChoice
        resetting = false
    }

    private func changed(files: Bool = false) {
        guard valid, loaded, !resetting, !sending else { return }
        tooLarge = false
        dirty = true
        filesChanged = filesChanged || files
        guard writing == nil else { return }
        writing = Task { [self] in
            defer { writing = nil }
            while dirty && valid {
                dirty = false
                do {
                    try await save()
                    problem = false
                } catch { problem = true }
            }
        }
    }

    func settled() async { while let writing { await writing.value } }

    func retry() { changed(files: true) }

    private func save(chatID: String? = nil, messageID: String? = nil) async throws {
        let record = hasDraft ? NewChatRecord(text: text, context: context, choice: choice, chatID: chatID, messageID: messageID) : nil
        var changes = [SavedReadChange("newChat.v1", in: scope, value: try record.map { try JSONEncoder().encode($0) })]
        if let workspaceChoice {
            changes.append(SavedReadChange("newChat.choice.v1", in: scope, value: try JSONEncoder().encode(workspaceChoice)))
        }
        let files = filesChanged
        filesChanged = false
        do {
            if files {
                let data = try await Self.encode(attachments)
                changes.append(SavedReadChange("newChat.files.v1", in: scope, value: data))
            }
            guard valid else { throw SendError.notSaved }
            try await cache.save(changes, of: workspace.account, at: Date())
        } catch {
            if files { filesChanged = true }
            throw error
        }
    }

    @concurrent private nonisolated static func encode(_ attachments: [DraftAttachment]) async throws -> Data? {
        attachments.isEmpty ? nil : try JSONEncoder().encode(attachments.map(NewChatFile.init))
    }

    func send(from model: SessionModel, using tapped: AgentChoice) async -> ChatCacheKey? {
        guard ready(in: model), model.newDraft === self else { return nil }
        let count = stopCount, screen = editor
        sending = true
        defer { sending = false }
        await settled()
        await model.waitForNewChatOptions()
        guard valid, model.canStartChat, editor == screen, !Task.isCancelled,
              model.agentOptions?.missing(agent: tapped.agent, model: tapped.model) == nil else { return nil }
        let pick = model.agentOptions?.requested(tapped, keeping: nil) ?? tapped
        guard var options = SendOptions(pick),
              let key = model.workspaces.startSession(in: workspace, fresh: true, reserved: generation),
              let target = model.scope.chats.store(for: key) else { return nil }
        choice = pick
        workspaceChoice = pick.forNextChat
        do {
            let files = try await stage(in: key)
            var upload = WaitingUpload(target: .message, text: text, items: files, agent: options.agent,
                                       model: options.model, effort: options.effort, speed: options.speed,
                                       permissionMode: options.permissionMode, preamble: context?.preamble.text,
                                       sideChatBreaks: context?.preamble.breaks)
            upload.stopCountAtTap = count
            try await save(chatID: key.chatID, messageID: upload.id)
            await target.sender.load()
            guard valid, !Task.isCancelled, model.canStartChat, editor == screen, model.scope.authorizes(.chat(key)),
                  model.agentOptions?.missing(agent: pick.agent, model: pick.model) == nil else {
                await removeStagedFiles(in: key)
                return nil
            }
            if let count { target.sender.adoptStopCountIfUnknown(count, for: key) }
            target.picked = pick
            if files.isEmpty {
                options.preamble = .fixed(context?.preamble)
                try await target.sender.send(SendContent(text: composedText), options: options, id: upload.id, files: upload)
            } else {
                try await target.sender.enqueue(upload)
                target.composer.isAsleep = { [weak workspaces = model.workspaces] in
                    workspaces?.document(key.workspace)?.state == .known(.stopped)
                }
                Task {
                    await target.composer.resumeFiles(files)
                    target.composer.trackUploads(userInitiated: true)
                    target.sender.filesQueued()
                }
            }
            clear()
            problem = false
            return key
        } catch SendError.tooLarge {
            await removeStagedFiles(in: key)
            tooLarge = true
            return nil
        } catch {
            await removeStagedFiles(in: key)
            problem = true
            return nil
        }
    }

    private func removeStagedFiles(in key: ChatCacheKey) async {
        for tile in attachments { try? await cache.attachments.delete(tile.id, in: key) }
    }

    private func stage(in key: ChatCacheKey) async throws -> [ComposerItem] {
        var items: [ComposerItem] = []
        for tile in attachments {
            guard valid, let file = tile.ready else { throw SendError.notSaved }
            let bytes: Data
            switch file.content {
            case .image(let data, _): bytes = data
            case .text(let words): bytes = Data(words.utf8)
            case .reference: throw SendError.missingAttachment
            }
            try await cache.attachments.write(bytes, as: file.id, in: key)
            items.append(ComposerItem(id: file.id, kind: file.kind == .image ? .photo : .file, name: file.name,
                                      detail: ComposerIntake.size(bytes.count), mimeType: file.mimeType,
                                      size: bytes.count, file: file.id, state: .waiting))
        }
        return items
    }
}
