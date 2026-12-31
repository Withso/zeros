import Foundation
import ZerosCore

/// A failed write stays with this sign-in until its organization returns or loses access.
@MainActor final class NewSessionWrites {
    let stream = SerialSaves()
    private(set) var unsaved: [OrganizationKey: NewSessionSnapshot] = [:]
    private var members: Set<String>?

    func remember(_ draft: NewSessionSnapshot?, for owner: OrganizationKey) {
        guard members?.contains(owner.organizationID) != false else { return }
        unsaved[owner] = draft
    }

    func keep(_ organizations: Set<String>) {
        stream.enqueue { @MainActor in
            self.members = organizations
            self.unsaved = self.unsaved.filter { organizations.contains($0.key.organizationID) }
        }
    }
}

/// One ordered stream per sign-in, including the last edit before switching organizations.
@MainActor final class NewSessionPersistence {
    private let disk: NewSessionStorage
    private let writes: NewSessionWrites
    private var loading = false
    private var loaded = false
    private var editedText = false
    private var copied = Set<String>()
    private var latest: NewSessionSnapshot?
    private(set) var failed = false

    init(disk: NewSessionStorage, writes: NewSessionWrites) {
        self.disk = disk
        self.writes = writes
    }

    func load(_ draft: WorkspaceDraft) {
        guard !loaded, !loading else { return }
        loading = true
        writes.stream.enqueue { @MainActor in await self.read(into: draft) }
    }

    private func read(into draft: WorkspaceDraft) async {
        defer { loading = false }
        do {
            let stored = try await disk.load()
            copied = stored?.fileIDs ?? []
            let unsaved = writes.unsaved[disk.owner]
            let saved: NewSessionSnapshot?
            if let unsaved { saved = try await disk.recover(unsaved) } else { saved = stored }
            // Edits can arrive before the read, even followed by a switch away and back. Commit them
            // in this turn of the serial stream, ahead of the next owner's read.
            if var current = latest, let saved {
                current.completedReceipt = saved.completedReceipt
                current.needsCleanup = saved.needsCleanup
                if current.waiting.isEmpty { current.waiting = saved.waiting }
                if !editedText { current.text = saved.text }
                else if (!saved.waiting.isEmpty || saved.needsCleanup || unsaved != nil), !saved.text.isEmpty,
                        current.text != saved.text {
                    current.text = [saved.text, current.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
                }
                if current.repository == nil {
                    current.repository = saved.repository
                    current.branch = saved.branch
                }
                if current.choice == nil { current.choice = saved.choice }
                let added = Set(current.attachments.map(\.id))
                current.attachments = saved.attachments.filter { !added.contains($0.id) } + current.attachments
                latest = current
            } else if let saved, saved.needsCleanup || unsaved != nil {
                latest = saved
            }
            loaded = true
            failed = false
            draft.restoreSession(latest ?? saved)
            await write(draft)
        } catch {
            failed = true
            if let latest { writes.remember(latest, for: disk.owner) }
            draft.storageProblem = true
        }
    }

    func save(_ snapshot: NewSessionSnapshot, editedText: Bool, draft: WorkspaceDraft) {
        let queued = latest != nil
        latest = snapshot
        self.editedText = editedText
        guard loaded else {
            if failed { writes.remember(snapshot, for: disk.owner) }
            return
        }
        guard !queued else { return }
        writes.stream.enqueue { @MainActor in await self.write(draft) }
    }

    private func write(_ draft: WorkspaceDraft) async {
        guard let next = latest else { return }
        latest = nil
        do {
            copied = try await disk.save(next, copied: copied)
            writes.remember(nil, for: disk.owner)
            failed = false
        } catch {
            writes.remember(next, for: disk.owner)
            failed = true
        }
        draft.storageProblem = failed
    }

    func settled() async { await writes.stream.settled() }
}
