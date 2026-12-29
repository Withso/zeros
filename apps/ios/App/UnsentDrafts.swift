import Foundation
import Observation
import ZerosCore

/// The messages started in an organization's chats on this phone and not sent yet. Their words are kept for the next
/// launch; photos and files count only while the app runs.
@MainActor @Observable
final class UnsentDrafts {
    /// The workspaces with one, by lowercase id.
    private(set) var workspaces: Set<String> = []
    private var marked: [String: Set<String>] = [:]
    /// By lowercase workspace id, then chat. An empty text was cleared before the saved copy was read.
    @ObservationIgnored private var texts: [String: [String: String]] = [:]
    @ObservationIgnored private var files: [String: Set<String>] = [:]
    /// New chat can open while the old field and queue are still being read.
    @ObservationIgnored private var recovering: [String: String] = [:]
    @ObservationIgnored private var deleted: [String: Set<String>] = [:]
    @ObservationIgnored private var unsaved: Set<String> = []
    @ObservationIgnored private var reading: Task<Bool, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?
    private let copy: SavedCopy?
    private let now: () -> Date

    init(copy: SavedCopy? = nil, now: @escaping () -> Date = Date.init) {
        self.copy = copy
        self.now = now
    }

    func contains(_ workspace: String) -> Bool { workspaces.contains(workspace) }

    func text(_ key: ChatCacheKey) -> String { texts[key.workspace.workspaceID.lowercased()]?[key.chatID] ?? "" }

    func keep(_ text: String, files hasFiles: Bool, for key: ChatCacheKey) {
        let id = key.workspace.workspaceID.lowercased()
        if hasFiles { files[id, default: []].insert(key.chatID) } else { files[id]?.remove(key.chatID) }
        if text != self.text(key) {
            texts[id, default: [:]][key.chatID] = text
            unsaved.insert(id)
            save()
        }
        count(id)
    }

    func chatIDs(in workspace: String) -> Set<String> {
        marked[workspace.lowercased()] ?? []
    }

    /// A first message, including one with only a photo, has no place in the server's list yet.
    func unlisted(in workspace: String, listed: Set<String>) -> String? {
        let id = workspace.lowercased()
        let excluded = listed.union(deleted[id] ?? [])
        if let pending = recovering[id], !excluded.contains(pending) { return pending }
        return chatIDs(in: id).subtracting(excluded).min()
    }

    func isDeleted(_ key: ChatCacheKey) -> Bool {
        deleted[key.workspace.workspaceID.lowercased()]?.contains(key.chatID) == true
    }

    func reserve(in workspace: ChatCacheKey.Workspace, list: CloudChatListResult) -> ChatCacheKey {
        let id = workspace.workspaceID.lowercased()
        deleted[id, default: []].formUnion(list.chatDeletions)
        let target = unlisted(in: id, listed: Set(list.chats.map(\.id))) ?? UUID().uuidString.lowercased()
        recovering[id] = target
        return ChatCacheKey(workspace: workspace, chatID: target)
    }

    func finished(_ target: ChatCacheKey) {
        let id = target.workspace.workspaceID.lowercased()
        if recovering[id] == target.chatID { recovering[id] = nil }
    }

    func move(from old: ChatCacheKey, to new: ChatCacheKey) {
        keep(text(old), files: false, for: new)
        keep("", files: false, for: old)
    }

    /// Spaces and line breaks alone are no message, as on the Mac.
    private static func says(_ text: String) -> Bool { text.contains { !$0.isWhitespace } }

    /// Reads what earlier launches kept. What was typed in this one stays. False when it can't be read now: the next
    /// change tries again.
    @discardableResult func restore() async -> Bool {
        guard let copy else { return true }
        let task = reading ?? Task { [weak self] in
            let saved = try? await copy.drafts()
            guard let self else { return false }
            guard let saved else {
                self.reading = nil
                return false
            }
            for (id, chats) in saved {
                self.texts[id] = chats.merging(self.texts[id] ?? [:]) { $1 }
                self.count(id)
            }
            return true
        }
        reading = task
        return await task.value
    }

    /// Access to the workspace ended: the account's store drops its copy, with everything else of the workspace.
    func forget(_ workspace: String) {
        let id = workspace.lowercased()
        texts[id] = nil
        files[id] = nil
        recovering[id] = nil
        deleted[id] = nil
        unsaved.remove(id)
        count(id)
    }

    private func count(_ id: String) {
        let written = (texts[id] ?? [:]).filter { Self.says($0.value) }.keys
        let chats = Set(written).union(files[id] ?? [])
        if chats != chatIDs(in: id) { marked[id] = chats.isEmpty ? nil : chats }
        let some = !chats.isEmpty
        guard some != workspaces.contains(id) else { return }
        if some { workspaces.insert(id) } else { workspaces.remove(id) }
    }

    /// One save at a time, each with the words as they are when it starts, so fast typing writes no more than it needs.
    private func save() {
        guard let copy, saving == nil else { return }
        saving = Task {
            defer { saving = nil }
            // Saved over a copy that wasn't read, a workspace's record would lose the words of its other chats.
            guard await restore() else { return }
            while let id = unsaved.popFirst() {
                await copy.save(drafts: (texts[id] ?? [:]).filter { Self.says($0.value) }, of: id, at: now())
            }
        }
    }

    /// Finishes once everything typed so far is saved.
    func settled() async { while let saving { await saving.value } }
}
