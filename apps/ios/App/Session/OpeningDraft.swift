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
    }

    private let key: ChatCacheKey.Workspace
    private let files: AttachmentFiles?
    private let saves = SerialSaves()
    private var restored = false
    private var moving = false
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
            let prefix = prior.text.parts + (prior.text.isBlank || text.isBlank ? [] : [.words("\n\n")])
            text = ComposerText(prefix + text.parts)
            selection.location += ComposerText(prefix).string.utf16.count
            pastes = prior.pastes + pastes
        }
        restored = true
        if typed { save() }
    }

    private func save() {
        guard restored, !moving, let files else { return }
        let data = isEmpty ? nil : try? JSONEncoder().encode(Content(text: text, pastes: pastes))
        saved = data
        saves.enqueue { [key] in try? await files.saveOpening(data, in: key) }
    }

    func settled() async { await saves.settled() }

    func move(to composer: ComposerModel) async {
        guard !moving, composer.key.workspace == key, composer.files === files, !isEmpty else { return }
        await composer.settled()
        await settled()
        guard !moving, let saved, let files, var draft = composer.lastDraft, !Task.isCancelled else { return }
        let before = draft.text, addition = text, brought = pastes
        func joined(_ words: ComposerText) -> ComposerText {
            ComposerText(before.parts + (before.isBlank || words.isBlank ? [] : [.words("\n\n")]) + words.parts)
        }
        draft.text = joined(addition)
        draft.items += brought.map(\.item)
        moving = true
        do {
            for paste in brought { try await files.write(Data(paste.words.utf8), as: paste.item.id, in: composer.key) }
            #if DEBUG
            if !brought.isEmpty { didWritePaste?() }
            #endif
            try Task.checkCancellation()
            try await files.moveOpening(saved, draft: draft, to: composer.key)
        } catch {
            moving = false
            save()
            return
        }
        // The field stays live during file I/O. Keep a final keystroke with the words that just moved.
        draft.text = joined(text)
        let offset = draft.text.string.utf16.count - text.string.utf16.count
        let cursor = NSRange(location: offset + selection.location, length: selection.length)
        self.saved = nil
        selection = NSRange()
        text = ComposerText()
        let moved = Set(brought.map { $0.item.id })
        pastes.removeAll { moved.contains($0.item.id) }
        moving = false
        if !isEmpty { save() }
        await composer.receiveOpening(draft, selection: cursor, added: brought.map(\.item))
    }
}
