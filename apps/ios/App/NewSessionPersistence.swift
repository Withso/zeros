import Foundation
import ZerosCore

/// One ordered stream per sign-in, including the last edit before switching organizations.
@MainActor final class NewSessionPersistence {
    private let disk: NewSessionStorage
    private let writes: SerialSaves
    private var loading = false
    private var loaded = false
    private var editedText = false
    private var copied = Set<String>()
    private var latest: NewSessionSnapshot?
    private(set) var failed = false

    init(disk: NewSessionStorage, writes: SerialSaves) {
        self.disk = disk
        self.writes = writes
    }

    func load(_ draft: WorkspaceDraft) {
        guard !loaded, !loading else { return }
        loading = true
        writes.enqueue { @MainActor in await self.read(into: draft) }
    }

    private func read(into draft: WorkspaceDraft) async {
        defer { loading = false }
        do {
            let saved = try await disk.load()
            copied = Set(saved?.attachments.compactMap { $0.prepared?.id } ?? [])
            // Edits can arrive before the read, even followed by a switch away and back. Commit them
            // in this turn of the serial stream, ahead of the next owner's read.
            if var current = latest, let saved {
                current.completedReceipt = saved.completedReceipt
                if !editedText { current.text = saved.text }
                if current.repository == nil {
                    current.repository = saved.repository
                    current.branch = saved.branch
                }
                if current.choice == nil { current.choice = saved.choice }
                let added = Set(current.attachments.map(\.id))
                current.attachments = saved.attachments.filter { !added.contains($0.id) } + current.attachments
                latest = current
            }
            loaded = true
            failed = false
            draft.restoreSession(latest ?? saved)
            await write(draft)
        } catch {
            failed = true
            draft.storageProblem = true
        }
    }

    func save(_ snapshot: NewSessionSnapshot, editedText: Bool, draft: WorkspaceDraft) {
        let queued = latest != nil
        latest = snapshot
        self.editedText = editedText
        guard loaded, !queued else { return }
        writes.enqueue { @MainActor in await self.write(draft) }
    }

    private func write(_ draft: WorkspaceDraft) async {
        guard let next = latest else { return }
        latest = nil
        do {
            copied = try await disk.save(next, copied: copied)
            failed = false
        } catch {
            failed = true
        }
        draft.storageProblem = failed
    }

    func settled() async { await writes.settled() }
}
