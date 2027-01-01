import Foundation
import ZerosCore

extension ChatStore {
    /// The field waits for the upload as usual. The queue takes exactly the tiles selected
    /// at the tap, with their final paths and the original prompt's id.
    func sendFirstUpload(id: String, options: SendOptions, in scope: OrganizationStores) {
        let words = composer.text
        let selected = composer.items.filter { !$0.staysBehind }.map(\.id)
        let count = sender.lastStopCount
        composer.send { [weak self, weak scope] content in
            guard let self, scope?.mayWrite(in: key.workspace) == true else { throw SendError.notSaved }
            let items = selected.compactMap { id in composer.items.first { $0.id == id } }
            guard !items.isEmpty, items.count == selected.count else { throw SendError.notSaved }
            var upload = WaitingUpload(target: .message, text: words, items: items, agent: options.agent,
                                       model: options.model, effort: options.effort, speed: options.speed,
                                       permissionMode: options.permissionMode, preamble: nil, firstMessageID: id)
            upload.stopCountAtTap = count
            try await sender.send(content, options: options, waits: true, id: id, files: upload)
        }
    }

    /// The process can stop between committing the queue and saving the cleared field. Resolve
    /// that overlap before the receipt can retire the only record of which tiles went.
    func finishFirstUpload(_ upload: WaitingUpload, drafts: UnsentDrafts) async -> Bool {
        await composer.load()
        guard !composer.isChanging else { return false }
        let ids = Set(upload.items.map(\.id))
        // The composer could have opened before the queue finished loading.
        if composer.items.contains(where: { ids.contains($0.id) }) {
            if let rest = composer.text.behind(upload.text) { composer.text = rest }
            for id in ids { composer.remove(id) }
        }
        await drafts.settled()
        do {
            try await composer.files.finishFirstUpload(upload, in: key)
            return true
        } catch { return false }
    }
}
