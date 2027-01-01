import Foundation
import ZerosCore

/// A failed write stays with this sign-in until its organization returns or loses access.
@MainActor final class NewSessionWrites {
    let stream = SerialSaves()
    let projectWrites = SerialSaves()
    private(set) var unsaved: [OrganizationKey: NewSessionSnapshot] = [:]
    struct Edit {
        let source: UUID
        let snapshot: NewSessionSnapshot
        let editedText: Bool
    }
    private(set) var unread: [OrganizationKey: [Edit]] = [:]
    private var members: Set<String>?

    // A partial field has never seen the pending messages on disk. It cannot replace a full snapshot.
    func rememberEdit(_ edit: Edit, for owner: OrganizationKey) {
        guard members?.contains(owner.organizationID) != false else { return }
        if unread[owner]?.last?.source == edit.source { unread[owner]?.removeLast() }
        unread[owner, default: []].append(edit)
    }

    func remember(_ draft: NewSessionSnapshot?, for owner: OrganizationKey) {
        guard members?.contains(owner.organizationID) != false else { return }
        unread[owner] = nil
        unsaved[owner] = draft
    }

    func keep(_ organizations: Set<String>) {
        stream.enqueue { @MainActor in
            self.members = organizations
            self.unread = self.unread.filter { organizations.contains($0.key.organizationID) }
            self.unsaved = self.unsaved.filter { organizations.contains($0.key.organizationID) }
        }
    }
}

/// One ordered stream per sign-in, including the last edit before switching organizations.
@MainActor final class NewSessionPersistence {
    private let disk: NewSessionStorage
    private let writes: NewSessionWrites
    private let source = UUID()
    private var loading = false
    private var loaded = false
    private var editedText = false
    private var mergePersonalEdits = false
    private var copied = Set<String>()
    private var latest: NewSessionSnapshot?
    private(set) var failed = false

    init(disk: NewSessionStorage, writes: NewSessionWrites) {
        self.disk = disk
        self.writes = writes
    }

    // Dismissing the page cancels the link, but edits made before this read still belong to its owner.
    func preserveWordsOnRestore() {
        if !loaded { mergePersonalEdits = true }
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
            var saved = stored
            if let unsaved { saved = try await disk.recover(unsaved) }
            // Older drafts saved only the separate create journal. A checked receipt always wins
            // over the field being edited while this read is on its way.
            if saved?.attempt == nil {
                let key = disk.owner
                let intent = try await disk.cache.createIntent(key.account, organizationID: key.organizationID)
                if let id = intent.key, id != saved?.completedReceipt, intent.request?.organizationId == key.organizationID {
                    if saved == nil { saved = NewSessionSnapshot(text: "", attachments: []) }
                    let receipt = NewSessionProjectReceipt(intent, project: nil, branch: intent.request?.baseBranch,
                                                           agentName: nil, choice: saved?.choice)
                    saved?.attempt = receipt
                }
            }
            let edits = writes.unread[disk.owner] ?? []
            for edit in edits where edit.source != source {
                saved = edit.snapshot.merging(saved, typed: edit.editedText, preserveWords: true)
            }
            if let latest {
                self.latest = latest.merging(saved, typed: editedText,
                                             preserveWords: mergePersonalEdits || failed || !edits.isEmpty || unsaved != nil)
            } else if let saved, saved.needsCleanup || unsaved != nil || !edits.isEmpty {
                latest = saved
            }
            loaded = true
            failed = false
            draft.restoreSession(latest ?? saved)
            await write(draft)
        } catch {
            failed = true
            if let latest { rememberEdit(latest) }
            draft.storageProblem = true
        }
    }

    func save(_ snapshot: NewSessionSnapshot, editedText: Bool, draft: WorkspaceDraft) {
        let queued = latest != nil
        latest = snapshot
        self.editedText = editedText
        guard loaded else {
            if failed { rememberEdit(snapshot) }
            return
        }
        guard !queued else { return }
        writes.stream.enqueue { @MainActor in await self.write(draft) }
    }

    func recordStop(_ snapshot: NewSessionSnapshot) throws {
        try disk.recordStop(snapshot, copied: copied)
    }

    private func rememberEdit(_ draft: NewSessionSnapshot) {
        writes.rememberEdit(.init(source: source, snapshot: draft, editedText: editedText), for: disk.owner)
    }

    private func write(_ draft: WorkspaceDraft) async {
        guard let next = latest else { return }
        latest = nil
        do {
            // A Stop during this write can depend only on files that survive its prune.
            let previous = copied
            copied.formIntersection(next.fileIDs)
            copied = try await disk.save(next, copied: previous)
            // The tap and this generation check run on the main actor. An older
            // completion cannot remove the next Stop, even for a second start.
            if let id = next.stopID, id == draft.stopID {
                do { try disk.retireStop(); draft.stopID = nil } catch {}
            }
            for item in draft.starts where item.stopWriteFailed &&
                next.starts.contains(where: { $0.receipt == item.id && $0.progress?.end == .stopping }) {
                item.stopWriteFailed = false
            }
            writes.remember(nil, for: disk.owner)
            failed = false
        } catch {
            writes.remember(next, for: disk.owner)
            failed = true
        }
        draft.storageProblem = failed || draft.starts.contains { $0.stopWriteFailed }
    }

    func settled() async { await writes.stream.settled() }
}

private extension NewSessionSnapshot {
    func merging(_ saved: Self?, typed: Bool, preserveWords: Bool) -> Self {
        guard let saved else { return self }
        var current = self
        current.completedReceipt = saved.completedReceipt
        current.attempt = saved.attempt
        current.starts = saved.starts
        current.stopID = saved.stopID
        current.abandoned = saved.abandoned
        if !typed || !saved.waiting.isEmpty {
            current.returnedFailure = saved.returnedFailure
            current.returnedDraft = saved.returnedDraft
        }
        current.sharedReceipts = saved.sharedReceipts
        current.needsCleanup = saved.needsCleanup
        if current.waiting.isEmpty { current.waiting = saved.waiting }
        if !typed { current.text = saved.text }
        else if (preserveWords || !saved.waiting.isEmpty || saved.needsCleanup), !saved.text.isEmpty,
                current.text != saved.text {
            current.text = [saved.text, current.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
        }
        if current.repository == nil {
            current.repository = saved.repository
            current.legacyProjectID = saved.legacyProjectID
            current.branch = saved.branch
            current.start = saved.start
            current.otherStarts = saved.otherStarts
        }
        if current.choice == nil { current.choice = saved.choice }
        let added = Set(current.attachments.map(\.id))
        current.attachments = saved.attachments.filter { !added.contains($0.id) } + current.attachments
        return current
    }
}
