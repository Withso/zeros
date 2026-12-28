import Foundation
import Observation
import ZerosCore

/// Until there is a chat, the workspace owns these words and long pastes.
@MainActor @Observable
final class OpeningDraft {
    private struct Paste: Codable {
        let item: ComposerItem
        let words: String
    }

    private struct Content: Codable {
        var text: ComposerText
        var pastes: [Paste]
        var destination: String?
        var started: Bool?
    }

    private let key: ChatCacheKey.Workspace
    private let files: AttachmentFiles?
    private let saves = SerialSaves()
    private var restored = false
    private var moving = false
    private var committing = false
    private(set) var destination: String?
    private(set) var started = false
    #if DEBUG
    @ObservationIgnored var didWritePaste: (() -> Void)?
    #endif
    private var saved: Data?
    private var pastes: [Paste] = [] { didSet { save() } }
    var selection = NSRange()
    var text = ComposerText() { didSet { if oldValue != text { save() } } }
    var isEmpty: Bool { text.isBlank && pastes.isEmpty }
    var items: [ComposerItem] { pastes.map(\.item) }
    let thumbnails = ComposerThumbnails { _ in nil }

    init(_ key: ChatCacheKey.Workspace, files: AttachmentFiles?) {
        self.key = key
        self.files = files
    }

    func paste(_ words: String) {
        guard pastes.count < AttachmentPolicy.maxCount else { return }
        pastes.append(Paste(item: ComposerModel.pastedItem(words, at: .now), words: words))
    }

    func remove(_ id: String) { pastes.removeAll { $0.item.id == id } }

    func reorder(_ id: String, _ index: Int) {
        guard let from = pastes.firstIndex(where: { $0.item.id == id }), pastes.indices.contains(index) else { return }
        var next = pastes
        next.insert(next.remove(at: from), at: index)
        pastes = next
    }

    func restore() async {
        guard !restored else { return }
        let read = try? await files?.opening(key)
        guard !restored else { return }
        let typed = !isEmpty
        if let read, let prior = try? JSONDecoder().decode(Content.self, from: read) {
            saved = read
            destination = prior.destination
            started = prior.started == true
            let prefix = prior.text.parts + (prior.text.isBlank || text.isBlank ? [] : [.words("\n\n")])
            text = ComposerText(prefix + text.parts)
            selection.location += ComposerText(prefix).string.utf16.count
            pastes = prior.pastes + pastes
        }
        restored = true
        if typed { save() }
    }

    private func save() {
        guard restored, !committing, let files else { return }
        if isEmpty { destination = nil; started = false }
        let data = isEmpty ? nil : try? JSONEncoder().encode(Content(text: text, pastes: pastes, destination: destination, started: started))
        saved = data
        saves.enqueue { [key] in try? await files.saveOpening(data, in: key) }
    }

    func settled() async { await saves.settled() }

    /// Once chosen, only this chat may receive the words, even if a different one is newest on retry.
    @discardableResult
    func move(to composer: ComposerModel, startedHere: Bool = false) async -> Bool {
        guard !moving, composer.key.workspace == key, composer.files === files, let files,
              destination == nil || destination == composer.key.chatID else { return false }
        if isEmpty { return true }
        moving = true
        defer { moving = false; committing = false }
        destination = composer.key.chatID
        started = startedHere
        save()
        await composer.settled()
        guard var draft = composer.lastDraft else { return false }
        let before = draft.text
        func joined() -> ComposerText {
            ComposerText(before.parts + (before.isBlank || text.isBlank ? [] : [.words("\n\n")]) + text.parts)
        }
        do {
            // Keep saving the field while copies are in flight. Take the final snapshot after the last copy.
            var written = Set<String>()
            while true {
                for paste in pastes where written.insert(paste.item.id).inserted {
                    try await files.write(Data(paste.words.utf8), as: paste.item.id, in: composer.key)
                    #if DEBUG
                    didWritePaste?()
                    #endif
                }
                let previous = saved
                await settled()
                try Task.checkCancellation()
                if saved == previous && pastes.allSatisfy({ written.contains($0.item.id) }) { break }
            }
            if isEmpty { return true }
            guard let saved else { return false }
            committing = true
            draft.text = joined()
            draft.items += items
            try await files.moveOpening(saved, draft: draft, to: composer.key)
        } catch {
            committing = false
            save()
            await settled()
            return false
        }
        // A keystroke during the rename now belongs to the chat. Flush it before showing the composer.
        while draft.text != joined() {
            draft.text = joined()
            do { try await files.save(draft, for: composer.key) } catch { break }
        }
        let offset = draft.text.string.utf16.count - text.string.utf16.count
        let cursor = NSRange(location: offset + selection.location, length: selection.length)
        let moved = Set(draft.items.map(\.id))
        let added = items.filter { moved.contains($0.id) }
        saved = nil
        selection = NSRange()
        text = ComposerText()
        pastes.removeAll { moved.contains($0.item.id) }
        committing = false
        if isEmpty { destination = nil; started = false } else { save() }
        await composer.receiveOpening(draft, selection: cursor, added: added)
        return isEmpty
    }
}
