import Foundation
import Observation
import ZerosCore

/// The messages started in an organization's chats on this phone and not sent yet. Their words are kept for the next
/// launch; photos and files count only while the app runs.
@MainActor @Observable
final class UnsentDrafts {
    /// The workspaces with one, by lowercase id.
    private(set) var workspaces: Set<String> = []
    /// By lowercase workspace id, then chat. An empty text was cleared before the saved copy was read.
    @ObservationIgnored private var texts: [String: [String: String]] = [:]
    @ObservationIgnored private var files: [String: Set<String>] = [:]
    @ObservationIgnored private var unsaved: Set<String> = []
    @ObservationIgnored private var reading: Task<Void, Never>?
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

    /// A chat with words here that `listed` doesn't name: a session started on this phone whose first message was never
    /// sent, so nothing else leads back to it.
    func unlisted(in workspace: String, listed: Set<String>) -> String? {
        texts[workspace.lowercased()]?.filter { !$0.value.isEmpty && !listed.contains($0.key) }.keys.min()
    }

    /// Reads what earlier launches kept. What was typed in this one stays.
    func restore() async {
        guard let copy else { return }
        let task = reading ?? Task { [weak self] in
            let saved = await copy.drafts()
            guard let self else { return }
            for (id, chats) in saved {
                self.texts[id] = chats.merging(self.texts[id] ?? [:]) { $1 }
                self.count(id)
            }
        }
        reading = task
        await task.value
    }

    /// Access to the workspace ended: the account's store drops its copy, with everything else of the workspace.
    func forget(_ workspace: String) {
        let id = workspace.lowercased()
        texts[id] = nil
        files[id] = nil
        unsaved.remove(id)
        count(id)
    }

    private func count(_ id: String) {
        let some = files[id]?.isEmpty == false || texts[id]?.values.contains { !$0.isEmpty } == true
        guard some != workspaces.contains(id) else { return }
        if some { workspaces.insert(id) } else { workspaces.remove(id) }
    }

    /// One save at a time, each with the words as they are when it starts, so fast typing writes no more than it needs.
    private func save() {
        guard let copy, saving == nil else { return }
        saving = Task {
            await restore()
            while let id = unsaved.popFirst() {
                await copy.save(drafts: (texts[id] ?? [:]).filter { !$0.value.isEmpty }, of: id, at: now())
            }
            saving = nil
        }
    }

    /// Finishes once everything typed so far is saved.
    func settled() async { while let saving { await saving.value } }
}
