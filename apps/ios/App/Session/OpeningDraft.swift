import Foundation
import Observation
import ZerosCore

/// Words typed before the workspace has chosen a chat. They never reserve a new chat ID.
@MainActor @Observable
final class OpeningDraft {
    private let key: ChatCacheKey.Workspace
    private let copy: SavedCopy?
    private let saves = SerialSaves()
    private var restored = false
    var selection = NSRange()
    var text = ComposerText() {
        didSet { if restored, oldValue != text { save() } }
    }

    init(_ key: ChatCacheKey.Workspace, copy: SavedCopy?) {
        self.key = key
        self.copy = copy
    }

    func restore() async {
        guard !restored, let copy else { return }
        let read = try? await copy.journal.savedRead("openingDraft", in: scope, of: key.account)
        guard !restored else { return }
        let typed = !text.isBlank
        if let read, let saved = try? JSONDecoder().decode(ComposerText.self, from: read.value) {
            let prefix = saved.parts + (typed ? [.words("\n\n")] : [])
            text = ComposerText(prefix + text.parts)
            selection.location += ComposerText(prefix).string.utf16.count
        }
        restored = true
        if typed { save() }
    }

    private var scope: SavedReadScope { .workspace(organizationID: key.organizationID, workspaceID: key.workspaceID) }

    private func save() {
        guard let copy else { return }
        let value = text.isBlank ? nil : try? JSONEncoder().encode(text)
        let change = SavedReadChange("openingDraft", in: scope, value: value)
        saves.enqueue { try? await copy.journal.save([change], of: copy.owner.account, at: .now) }
    }

    func settled() async { await saves.settled() }

    func move(to composer: ComposerModel) {
        guard !text.isBlank else { return }
        let prefix = composer.text.isBlank ? [] : composer.text.parts + [.words("\n\n")]
        composer.text = ComposerText(prefix + text.parts)
        composer.selection = NSRange(location: ComposerText(prefix).string.utf16.count + selection.location, length: selection.length)
        // The chat's own save is deferred while typing. Keep the workspace copy until it finishes.
        saves.enqueue { await composer.settled() }
        selection = NSRange()
        text = ComposerText()
    }
}
