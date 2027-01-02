import Foundation
import Observation
import PhotosUI
import SwiftUI
import ZerosCore

/// The message you are writing in one chat: its words with their pills, what you bring with them, and how far that is.
/// It lives as long as the chat's store, so uploads go on when you leave the chat, and it is saved on this iPhone.
@MainActor @Observable
final class ComposerModel {
    /// The one line above the field.
    enum Note: Equatable {
        /// So many files didn't fit in.
        case leftOut(Int)
        case cameraOff
        case words(String)
    }

    let key: ChatCacheKey
    let files: AttachmentFiles
    let thumbnails: ComposerThumbnails

    var text = ComposerText() { didSet { if text != oldValue { changed() } } }
    /// The cursor or the selection, counted in UTF-16.
    var selection = NSRange()
    private(set) var items: [ComposerItem] = [] {
        didSet {
            guard items != oldValue else { return }
            changed()
            listen()
        }
    }
    /// What a waiting item waits for, when it isn't only its turn.
    private(set) var waits: [String: AttachmentUpdate.Wait] = [:]
    /// Dropped and still in the air.
    private(set) var flying: Set<String> = []
    /// You tapped Send, and the message goes once its files are in the workspace.
    var isLeaving: Bool { pending != nil }
    var waiting: WaitingUpload? { pending?.upload }
    @ObservationIgnored var record: @MainActor (WaitingUpload?) async throws -> Void = { _ in }
    @ObservationIgnored private var recording: Task<Void, Never>?
    @ObservationIgnored weak var sender: ChatSender?
    @ObservationIgnored var diskFull: (String?) -> Void = { _ in }
    @ObservationIgnored private var pendingImports: [String: PromptAttachment] = [:]
    @ObservationIgnored private var unwritten: [String: @MainActor (ComposerModel) async throws -> Void] = [:]
    var note: Note?
    /// The ones of Apple's picker, by their tile.
    var picked: [String: PhotosPickerItem] = [:]

    /// Keeps the words where Home looks for unsent messages, and says whether files wait beside them.
    @ObservationIgnored var mirrored: (String, Bool) -> Void = { _, _ in }
    /// Called only from the file and paste pickers, never from restoring a draft.
    @ObservationIgnored var inserted: () -> Void = {}
    @ObservationIgnored private var wokeAt: Date?
    /// The existing send can still start a sleeping workspace while waiting for an upload.
    @ObservationIgnored var wake: () async throws -> Void = {}
    /// For side chats and queued edits, the sender measures the complete request before saving it.
    @ObservationIgnored var usesExactRequestSize: () -> Bool = { false }
    @ObservationIgnored var isAsleep: () -> Bool = { false }
    /// It isn't on its way any more: it was sent, or something kept it here.
    @ObservationIgnored var stayed: () -> Void = {}

    @ObservationIgnored private let bridge: WorkspaceBridge?
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let pause: Duration
    @ObservationIgnored private lazy var uploads = AttachmentUploads(
        chat: key, files: files,
        request: { [bridge] op, params, timeout in
            guard let bridge else { throw AttachmentRequestError.offline }
            #if DEBUG
            // Hold the fixture before the bridge starts the request timeout.
            if FixtureTransport.uploadAfterNext, op == "attachment.write",
               !FixtureTransport.resumeFile || params["offset"] != nil {
                for await _ in FixtureTransport.uploadGate.stream {}
            }
            #endif
            do { return try await bridge.request(op, params, timeout: timeout) } catch let failure as WorkspaceRequestFailure {
                throw AttachmentRequestError(failure)
            }
        },
        begin: { [weak self] batch, expire in
            BackgroundUpload.begin(batch) { [weak self] active in
                self?.uploadTaskEnded(active: active)
                await expire(active)
            }
        },
        updated: { [weak self] in await self?.take($0) })
    /// The message you were writing before you began to change a waiting one.
    @ObservationIgnored private var aside: (text: ComposerText, items: [ComposerItem])?
    /// Keep the words and the order of the tiles. Only their upload results are still to come.
    private struct Pending {
        let id = UUID()
        let text: ComposerText
        let tiles: [String]
        var upload: WaitingUpload?
        var requestedWake = false
        let deliver: @MainActor (SendContent) async throws -> Void
    }

    @ObservationIgnored private var unfinishedEdit: WaitingUpload?

    private var pending: Pending? {
        didSet {
            guard let oldValue, pending == nil else { return }
            if let upload = oldValue.upload, !ended, !queuesDirectly(upload) {
                if case .queued = upload.target, isChanging { keepEditing(upload) }
                else { keep(nil) }
            }
            trackUploads()
            stayed()
        }
    }

    /// Keep the current field and the queue hold together until Save or Stop editing.
    func keepEditing(_ upload: WaitingUpload) {
        var edit = upload
        edit.needsSave = true
        edit.text = text
        edit.items = items
        unfinishedEdit = edit
        keep(edit)
    }

    private func keep(_ upload: WaitingUpload?) {
        let previous = recording
        recording = Task {
            await previous?.value
            do { try await record(upload) } catch {
                guard let upload, waiting?.id == upload.id || unfinishedEdit?.id == upload.id else { return }
                if waiting?.id == upload.id { pending = nil }
                if error as? SendError == .diskFull { return diskFull(nil) }
                note = .words(String(localized: "Couldn’t save this message. Try again."))
            }
        }
    }

    @ObservationIgnored private var isDelivering = false
    @ObservationIgnored private var loading: Task<Void, Never>?
    /// The saved message was read, so this one may be written over it.
    @ObservationIgnored private var isLoaded = false
    /// The words came from Home's copy, which has no pills.
    @ObservationIgnored private var isPlainCopy = false
    @ObservationIgnored private var unsaved = false
    @ObservationIgnored private var saving: Task<Void, Never>?
    #if DEBUG
    @ObservationIgnored var didSaveDraft: (@MainActor (ComposerDraft) async -> Void)?
    #endif
    @ObservationIgnored private var listening: Task<Void, Never>?
    @ObservationIgnored private var ended = false
    /// A sample's files are where the drawing has them.
    @ObservationIgnored private var isStill = false

    init(key: ChatCacheKey, files: AttachmentFiles, bridge: WorkspaceBridge? = nil, now: @escaping () -> Date = Date.init,
         pause: Duration = .milliseconds(300)) {
        self.key = key
        self.files = files
        self.bridge = bridge
        self.now = now
        self.pause = pause
        thumbnails = ComposerThumbnails { [files, key] item in item.file.flatMap { files.url($0, in: key) } }
    }

    // MARK: What it is

    /// Nothing written and nothing brought along.
    var isEmpty: Bool { text.isBlank && items.isEmpty }
    /// How many more files the message can take.
    var room: Int { max(0, AttachmentPolicy.maxCount - items.count { !$0.staysBehind }) }
    /// One didn't go up, and the message waits for you to try again or to take it away.
    var hasFailed: Bool { items.contains { $0.state == .failed } }
    var hasMessageContent: Bool { !text.isBlank || items.contains { !$0.staysBehind } }
    var canSend: Bool { !hasFailed && hasMessageContent }
    /// The message as it stands, saved or sent.
    private var words: ComposerText { aside?.text ?? text }

    // MARK: The saved copy

    func claimDraftWake(at date: Date = .now) -> Bool {
        guard isLoaded, !ended, !isChanging else { return false }
        if let wokeAt, (0..<3600).contains(date.timeIntervalSince(wokeAt)) { return false }
        wokeAt = date
        changed()
        return true
    }

    /// Reads what you left here. What you wrote meanwhile stays.
    func load() async {
        let task = loading ?? Task {
            let saved = try? await files.draft(key)
            guard !ended else { return }
            isLoaded = true
            if var saved {
                wokeAt = saved.wokeAt
                // A crash between the queue commit and draft cleanup can leave the same tiles in both.
                for entry in sender?.queue.entries ?? [] {
                    guard let upload = entry.upload else { continue }
                    let sent = Set(upload.items.map(\.id))
                    guard saved.items.contains(where: { sent.contains($0.id) }) else { continue }
                    saved.items.removeAll { sent.contains($0.id) }
                    saved.text = saved.text.behind(upload.text) ?? saved.text
                }
                if let aside {
                    self.aside = (aside.text.isBlank || isPlainCopy ? saved.text : aside.text, saved.items + aside.items)
                } else {
                    if text.isBlank || isPlainCopy { set(saved.text) }
                    items = saved.items + items
                }
                await uploads.add(saved.items, fromDraft: true)
            } else if !isEmpty {
                changed()
            }
            isPlainCopy = false
        }
        loading = task
        await task.value
    }

    /// Words kept by the screen before this one, or by Home.
    func adopt(_ plain: String) {
        guard isEmpty, !plain.isEmpty, aside == nil else { return }
        isPlainCopy = !isLoaded
        set(ComposerText(plain))
    }

    private func changed() {
        #if DEBUG
        if FixtureTransport.uploadAfterNext, text.string.hasSuffix("next") {
            FixtureTransport.uploadGate.continuation.finish()
        }
        #endif
        if aside == nil { mirrored(text.copied, !items.isEmpty) }
        guard isLoaded, !ended else { return }
        unsaved = true
        guard saving == nil else { return }
        saving = Task {
            while unsaved {
                try? await Task.sleep(for: pause)
                unsaved = false
                await save()
            }
            saving = nil
        }
    }

    private func save() async {
        // The queue saves the edit. Keep what was here before it and what was added after tapping Save.
        if let unfinishedEdit, pending == nil, !ended { keepEditing(unfinishedEdit) }
        guard let lastDraft, (try? await files.save(lastDraft, for: key)) != nil else { return }
        #if DEBUG
        await didSaveDraft?(lastDraft)
        #endif
    }

    /// Finishes once everything written so far is saved.
    func settled() async {
        await recording?.value
        while let saving { await saving.value }
        await recording?.value
    }

    /// Deletion can arrive before the upload is journalled. Capture the remaining draft before
    /// clearing the pending send, while its tiles and any later typing are still distinguishable.
    @ObservationIgnored private(set) var removedSend: (upload: WaitingUpload, rest: ComposerDraft?)?

    /// Access to the chat ended.
    func invalidate(keepingDraft: Bool = false) {
        if keepingDraft, let waiting { removedSend = (waiting, lastDraft) }
        ended = true
        unwritten.removeAll()
        pendingImports.removeAll()
        listening?.cancel()
        pending = nil
        // A delayed save still reads these words and files after the chat disappears.
        if !keepingDraft {
            text = ComposerText()
            items = []
        }
        waits = [:]
        Task { await uploads.cancelAll() }
    }

    // MARK: Words

    func apply(_ edit: ComposerText.Edit) {
        text = edit.text
        selection = NSRange(location: edit.cursor, length: 0)
    }

    /// At the cursor, or in the place of what is selected.
    func insert(_ words: ComposerText) { apply(text.replacing(selection, with: words)) }

    private func set(_ new: ComposerText) {
        text = new
        selection = NSRange(location: new.string.utf16.count, length: 0)
    }

    /// Words that went. What you wrote meanwhile is the next message, also when it stands right behind them, and what you
    /// selected there stays selected.
    private func takeAway(_ sent: ComposerText) {
        guard !sent.string.isEmpty, let next = text.behind(sent) else { return }
        let gone = sent.string.utf16.count
        let start = max(0, selection.location - gone), end = max(start, NSMaxRange(selection) - gone)
        text = next
        selection = NSRange(location: start, length: end - start)
    }

    // MARK: What you bring

    /// Keeps a place for one that is being read. False when the message is full.
    func hold(_ item: ComposerItem, flies: Bool = false) -> Bool {
        guard room > 0, !ended else { return false }
        if flies { flying.insert(item.id) }
        items.append(item)
        return true
    }

    /// Replace in place, including at the tile limit. The new upload gets its own id.
    func replaceReview(_ id: String, with item: ComposerItem) -> Bool {
        guard !ended, let index = items.firstIndex(where: { $0.id == id }) else { return false }
        items[index] = item
        waits[id] = nil
        Task { await uploads.cancel(id) }
        return true
    }

    func keepForRetry(_ id: String, _ retry: @escaping @MainActor (ComposerModel) async throws -> Void) {
        guard !ended, (items + (aside?.items ?? [])).contains(where: { $0.id == id }) else { return }
        unwritten[id] = retry
        let handedOver = pendingImports[id]?.id
        if handedOver != nil && isChanging { return }
        stopWaiting()
        diskFull(handedOver)
    }

    func keepBytes(_ ready: ComposerItem, _ bytes: Data) {
        keepSource(ready, .data(bytes))
    }

    func keepSource(_ ready: ComposerItem, _ source: ComposerIntake.Source) {
        keepForRetry(ready.id) { model in
            try await source.save(ready.id, into: model.files, of: model.key)
            var item = ready
            item.quote = (model.items + (model.aside?.items ?? [])).first { $0.id == ready.id }?.quote
            model.place(item)
        }
    }

    private func retryWrite(_ id: String) {
        guard let retry = unwritten.removeValue(forKey: id) else { return }
        Task {
            do { try await retry(self) }
            catch {
                if GRDBChatCache.storageFailure(error) { return keepForRetry(id, retry) }
                guard !ended, items.contains(where: { $0.id == id }) else { return }
                unwritten[id] = retry
                stopWaiting()
                note = .words(String(localized: "Couldn’t save this message. Try again."))
            }
        }
    }

    /// One was read: it goes up, or its tile says why it can't.
    func place(_ item: ComposerItem) {
        guard item.state != .preparing else { return }
        // Reviews already saved their full conversation with the upload.
        guard item.file != nil, item.review == nil, item.quote != nil || item.kind == .comment else { return finishPlacing(item) }
        Task {
            var ready = item
            do { try await files.saveSource(item, in: key) }
            catch { ready.state = .notFound }
            finishPlacing(ready)
        }
    }

    private func finishPlacing(_ item: ComposerItem) {
        if let index = aside?.items.firstIndex(where: { $0.id == item.id }) {
            // It belongs to the message that waits beside the one you are changing.
            aside?.items[index] = item
            changed()
            Task { await uploads.add([item]) }
            return
        }
        guard let index = items.firstIndex(where: { $0.id == item.id }) else {
            // You took it away meanwhile.
            if sender?.fileChanged(item.id, state: item.state, wait: nil) == true { return }
            if let file = item.file { Task { try? await files.delete(file, in: key) } }
            return
        }
        items[index] = item
        // A picker may still have been copying the file at the tap.
        if var upload = waiting, !queuesDirectly(upload), let index = upload.items.firstIndex(where: { $0.id == item.id }),
           upload.items[index].file != item.file {
            upload.items[index] = item
            pending?.upload = upload
            keep(upload)
        }
        Task { await uploads.add([item]) }
        // The message may have waited for this one, and it can't go.
        proceed()
    }

    /// Brings back a tile you took away.
    typealias Undo = () -> Void

    /// Its copy stays on this iPhone until the next launch, so Undo needs nothing else.
    @discardableResult func remove(_ id: String) -> Undo? {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return nil }
        let item = items.remove(at: index)
        unwritten[id] = nil
        pendingImports[id] = nil
        waits[id] = nil
        flying.remove(id)
        Task { await uploads.cancel(id) }
        proceed()
        guard item.state != .preparing else { return nil }
        return { [weak self] in
            guard let self, !self.ended, !self.items.contains(where: { $0.id == id }) else { return }
            var item = item
            if case .uploading = item.state { item.state = .waiting }
            self.items.insert(item, at: min(index, self.items.count))
            Task { await self.uploads.add([item], fromDraft: true) }
        }
    }

    func move(_ id: String, to index: Int) {
        guard let old = items.firstIndex(where: { $0.id == id }) else { return }
        var moved = items
        let item = moved.remove(at: old)
        moved.insert(item, at: min(max(0, index), moved.count))
        items = moved
    }

    @ObservationIgnored private(set) var uploadsPaused = false
    @ObservationIgnored private var sendingFiles = Set<String>()

    func uploadTaskEnded(active: Bool) { uploadsPaused = !active }

    func foreground() async {
        uploadsPaused = false
        await uploads.foreground()
    }

    func trackUploads(userInitiated: Bool = false) {
        var ids = Set(pending?.tiles ?? [])
        for row in sender?.queue.entries ?? [] where row.state != .notSent && row.fileFailure == nil {
            if let upload = row.upload { ids.formUnion(upload.items.map(\.id)) }
        }
        guard ids != sendingFiles || userInitiated else { return }
        if userInitiated { uploadsPaused = false }
        sendingFiles = ids
        Task { await uploads.sending(ids, userInitiated: userInitiated) }
    }

    func retry(_ id: String) {
        let wasPaused = uploadsPaused
        uploadsPaused = false
        Task {
            await uploads.retry(id)
            if wasPaused { await sender?.drain() }
        }
    }

    /// Right behind one, such as a video's pictures.
    func add(_ new: [ComposerItem], behind id: String) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        items.insert(contentsOf: new, at: index + 1)
        Task { await uploads.add(new) }
    }

    /// Another in the place of one, such as a photo you drew on.
    func replace(_ id: String, with new: [ComposerItem]) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        items.replaceSubrange(index...index, with: new)
        proceed()
        // What you ticked stays ticked, for its drawing.
        if let photo = picked.removeValue(forKey: id), let first = new.first { picked[first.id] = photo }
        waits[id] = nil
        Task {
            await uploads.cancel(id)
            await uploads.add(new)
        }
    }

    /// It flew to its tile, and this is what was seen of it.
    func landed(_ id: String, _ picture: UIImage?) {
        if let picture { thumbnails.show(picture, for: id) }
        flying.remove(id)
    }

    /// You drew on a photo: another picture in its place, with the drawing.
    func drew(_ id: String, _ url: URL) {
        guard let photo = items.first(where: { $0.id == id }) else { return }
        let new = ComposerIntake.newID(), name = (photo.name as NSString).deletingPathExtension + "." + url.pathExtension
        Task {
            let drawn = await ComposerIntake.read(url, id: new, name: name, into: files, of: key)
            try? FileManager.default.removeItem(at: url)
            replace(id, with: [drawn])
        }
    }

    func url(of item: ComposerItem) -> URL? { item.file.flatMap { files.url($0, in: key) } }

    private func take(_ update: AttachmentUpdate) {
        _ = sender?.fileChanged(update.id, state: update.state, wait: update.waitsFor)
        guard let index = items.firstIndex(where: { $0.id == update.id }) else {
            // It belongs to the message that waits beside the one you are changing.
            if let index = aside?.items.firstIndex(where: { $0.id == update.id }) { aside?.items[index].state = update.state }
            return
        }
        if waits[update.id] != update.waitsFor { waits[update.id] = update.waitsFor }
        items[index].state = update.state
        proceed()
    }

    // MARK: Sending

    /// The queue remembers what was tapped. The draft can also contain words and files added afterwards.
    func recover(_ upload: WaitingUpload, editing: Bool) async {
        await load()
        guard !ended else { return }
        let recovered = (try? await files.restored(upload.items, in: key)) ?? []
        guard !ended else { return }
        if editing {
            aside = (text, items)
            set(upload.text)
            items = recovered
            if upload.needsSave == true { unfinishedEdit = upload }
        } else {
            if text.isBlank { set(upload.text) }
            let known = Set(items.map(\.id))
            items += recovered.filter { !known.contains($0.id) }
        }
        await uploads.add(recovered, fromDraft: true)
    }

    /// Sends the message, or, while its files are still on their way, does so once they are there. A second tap takes
    /// that back.
    func send(upload: WaitingUpload? = nil, userInitiated: Bool = true,
              _ deliver: @escaping @MainActor (SendContent) async throws -> Void) {
        guard !isLeaving else { return stopWaiting() }
        guard canSend, !ended else { return }
        note = nil
        let selected = upload?.items ?? items.filter { !$0.staysBehind }
        let message = Pending(text: upload?.text ?? text, tiles: selected.map(\.id), upload: upload, deliver: deliver)
        pending = message
        trackUploads(userInitiated: userInitiated)
        for id in message.tiles { retryWrite(id) }
        #if DEBUG
        if FixtureTransport.missingPhoto { FixtureTransport.photoGate.continuation.finish() }
        #endif
        if let upload, !queuesDirectly(upload) {
            unfinishedEdit = nil
            keep(upload)
        }
        proceed()
    }

    /// A restored send may learn that the workspace sleeps from the upload before a screen opens.
    private func wakeIfNeeded(_ message: Pending) {
        guard !message.requestedWake, isAsleep() || message.tiles.contains(where: { waits[$0] == .workspace }) else { return }
        pending?.requestedWake = true
        Task {
            guard pending?.id == message.id, !isDelivering else { return }
            do {
                try await wake()
                await uploads.workspaceAwake()
            } catch {
                guard pending?.id == message.id, !isDelivering else { return }
                pending = nil
                note = .words(String(localized: "The workspace didn’t start. Try again."))
            }
        }
    }

    func stopWaiting() {
        if !isDelivering { pending = nil }
    }

    private func tiles(_ message: Pending) -> [ComposerItem] {
        message.tiles.compactMap { id in items.first { $0.id == id } }
    }

    private func queuesDirectly(_ upload: WaitingUpload) -> Bool {
        if case .message = upload.target { return sender != nil }
        return false
    }

    private func proceed() {
        guard let message = pending, !isDelivering else { return }
        let selected = tiles(message)
        // Removing, replacing or losing a tile stops the send. Never send just the rest.
        guard selected.count == message.tiles.count, !selected.contains(where: { $0.staysBehind || $0.state == .failed }) else {
            pending = nil
            return
        }
        guard selected.allSatisfy({ if case .uploaded = $0.state { true } else { false } }) else {
            guard var upload = message.upload, queuesDirectly(upload), let sender else { return wakeIfNeeded(message) }
            // A picker can still own the only copy. Don't clear the field until all sources belong to this chat.
            guard selected.allSatisfy({ item in
                if case .uploaded = item.state { return true }
                return item.state != .preparing && item.file != nil
            }) else { return }
            upload.items = selected
            isDelivering = true
            recording = Task {
                guard !ended, pending?.id == message.id else { return }
                do {
                    try await sender.enqueue(upload)
                    guard !ended else { return }
                    for item in tiles(message) where waits[item.id] != nil || !selected.contains(item) {
                        _ = sender.fileChanged(item.id, state: item.state, wait: waits[item.id])
                    }
                    clearSent(message.text, selected, changing: false)
                } catch SendError.diskFull {
                    diskFull(nil)
                } catch {
                    note = .words(String(localized: "Couldn’t save this message. Try again."))
                }
                isDelivering = false
                pending = nil
                sender.filesQueued()
                await save()
            }
            return
        }
        isDelivering = true
        Task {
            await recording?.value
            guard !ended, pending?.id == message.id else {
                isDelivering = false
                return
            }
            await finish((message.text, selected), with: message.deliver)
            isDelivering = false
            pending = nil
        }
    }

    private func finish(_ sent: (text: ComposerText, items: [ComposerItem]),
                        with deliver: @MainActor (SendContent) async throws -> Void) async {
        let message = ComposerMessage(sent.text, items: sent.items)
        guard waiting?.preamble != nil || usesExactRequestSize() || message.fits else {
            note = .words(String(localized: "This message is too long to send."))
            return
        }
        let wasChanging = isChanging
        do {
            try await deliver(SendContent(text: message.text, prompt: message.prompt, bubble: message.bubble,
                                          names: message.attachments.map(\.name)))
        } catch SendError.diskFull {
            diskFull(nil)
            return
        } catch SendError.empty, SendError.inProgress {
            return
        } catch SendError.tooLarge {
            note = .words(String(localized: "This message is too long to send."))
            return
        } catch SendError.gone {
            note = .words(String(localized: "This message was already sent."))
            return
        } catch {
            note = .words(String(localized: "Couldn’t save this message. Try again."))
            return
        }
        guard !ended else { return }
        // A waiting message that you changed is away already, and what stood here before is back.
        clearSent(sent.text, sent.items, changing: wasChanging)
    }

    private func clearSent(_ text: ComposerText, _ sentItems: [ComposerItem], changing: Bool) {
        if !changing { wokeAt = nil }
        if isChanging == changing { takeAway(text) }
        // One that can't go stays for you to see.
        let gone = Set(sentItems.filter { !$0.staysBehind }.map(\.id))
        items.removeAll { gone.contains($0.id) }
        for id in gone {
            waits[id] = nil
            picked[id] = nil
        }
    }

    /// The message without its words; nil without anything you brought.
    var filesOnly: SendContent? {
        guard let pending else { return nil }
        let message = ComposerMessage(ComposerText(), items: tiles(pending))
        guard !message.attachments.isEmpty else { return nil }
        return SendContent(text: "", prompt: message.prompt, bubble: message.bubble, names: message.attachments.map(\.name))
    }

    /// It was answered, or the app did what it asks.
    func clear() {
        note = nil
        set(ComposerText())
        for item in items { remove(item.id) }
    }

    /// The field at removal, including changes that did not make it to disk.
    var lastDraft: ComposerDraft? {
        guard isLoaded else { return nil }
        if let aside, waiting != nil, let pending {
            let next = following(aside, pending)
            return ComposerDraft(text: next.text, items: next.items, changedAt: now(), wokeAt: wokeAt)
        }
        return ComposerDraft(text: words, items: aside?.items ?? items, changedAt: now(), wokeAt: wokeAt)
    }

    /// The opening has already been committed on disk. An edit keeps the ordinary draft aside.
    func receiveOpening(_ draft: ComposerDraft, selection: NSRange, added: [ComposerItem]) async {
        guard !ended else { return }
        if aside != nil {
            aside = (draft.text, draft.items)
            mirrored(draft.text.copied, !draft.items.isEmpty)
            changed()
        } else {
            text = draft.text
            self.selection = selection
            items = draft.items
        }
        if !added.isEmpty { await uploads.add(added, fromDraft: true) }
    }

    struct QueuedEdit {
        let id: String
        let text: ComposerText
        let items: [ComposerItem]
    }

    /// A deleted chat's waiting messages, followed by what was in its field. This is a draft, never a send.
    func recover(_ waiting: [QueuedSend], edit: QueuedEdit?, field: ComposerDraft, from old: ChatCacheKey) async throws {
        await load()
        var messages: [ComposerText] = []
        var brought: [ComposerItem] = []
        var local = field.items
        for entry in waiting {
            if let edit, edit.id == entry.id {
                messages.append(edit.text)
                brought += edit.items
                local += edit.items
                continue
            }
            if let upload = entry.upload {
                messages.append(upload.text)
                brought += upload.items
                local += upload.items
                continue
            }
            let request = try JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody)
            let message = ComposerMessage.recover(request.withoutPreamble(entry.sideChatBreaks))
            messages.append(message.text)
            for var item in await files.restoringSources(message.items, in: old) {
                if let url = files.url(item.id, in: old), FileManager.default.fileExists(atPath: url.path) {
                    item.file = item.id
                    local.append(item)
                }
                brought.append(item)
            }
            for attachment in message.inline {
                guard var held = inlineFile(attachment) else { continue }
                try await files.write(held.bytes, as: held.item.id, in: key)
                held.item.file = held.item.id
                held.item.state = .waiting
                brought.append(held.item)
            }
        }
        brought += field.items
        for item in local {
            if let name = item.file, let url = files.url(name, in: old), FileManager.default.fileExists(atPath: url.path) {
                try await files.copy(url, as: name, in: key)
            }
        }
        for item in brought {
            if item.review != nil, let review = await files.review(item.id, in: old) {
                try await files.saveReview(review.comment, item: item, in: key)
            } else if item.quote != nil {
                try await files.saveSource(item, in: key)
            }
        }

        guard !ended else { throw SendError.gone }
        // Read the destination last. You may already have opened New chat and written there while the files copied.
        // A suffix typed during the queue write still belongs on the same line on recovery.
        var tail = field.text
        if waiting.last?.upload != nil, tail.string.first?.isWhitespace == true, let last = messages.popLast() {
            tail = ComposerText(last.parts + tail.parts)
        }
        let parts = ([words] + messages + [tail]).filter { !$0.isBlank }.map(\.parts)
        let joined = ComposerText(Array(parts.joined(separator: [.words("\n\n")])))
        if let aside {
            self.aside = (joined, aside.items + brought)
            mirrored(joined.copied, !aside.items.isEmpty || !brought.isEmpty)
        } else {
            set(joined)
            items += brought
        }
        guard let lastDraft else { throw SendError.gone }
        try await files.save(lastDraft, for: key)
        await uploads.add(brought, fromDraft: true)
    }

    /// Another chat's words and files, for one that goes on with another agent.
    func takeOver(_ other: ComposerModel) async {
        await load()
        guard !ended else { return }
        let imports = other.pendingImports
        let words = other.text, brought = other.items.filter { $0.state != .preparing || imports[$0.id] != nil }
        other.clear()
        restore(words)
        for var item in brought {
            if let attachment = imports[item.id] {
                items.append(item)
                await finishImport(attachment)
                continue
            }
            if let url = other.url(of: item) {
                do { try await files.copy(url, as: item.id, in: key) } catch { item.file = nil }
            }
            if case .uploading = item.state { item.state = .waiting }
            if item.state == .waiting, item.file == nil { item.state = .notFound }
            items.append(item)
        }
        let copies = items.filter { imports[$0.id] == nil && pendingImports[$0.id] == nil }
        await uploads.add(brought.isEmpty ? [] : copies, fromDraft: true)
    }

    /// Another message for this chat, with a field of its own that nobody sees and nothing saves.
    func beside(_ draft: ComposerDraft) -> ComposerModel {
        let other = ComposerModel(key: key, files: files, bridge: bridge, now: now, pause: pause)
        other.wake = wake
        other.set(draft.text)
        other.items = draft.items
        Task { await other.uploads.add(draft.items, fromDraft: true) }
        return other
    }

    // MARK: Changing a waiting message

    /// Puts a waiting message into the field. What stood there comes back afterwards.
    func beginEditing(_ request: CloudPromptRequest, skills: Set<String> = []) async {
        let message = ComposerMessage.recover(request, skills: skills)
        stopWaiting()
        if aside == nil { aside = (text, items) }
        note = nil
        set(message.text)
        items = message.items.map(withPicture)
        if items.contains(where: { $0.kind == .quote || $0.kind == .comment }) {
            let restored = await files.restoringSources(items, in: key)
            for item in restored where item.kind == .quote || item.kind == .comment {
                if let index = items.firstIndex(where: { $0.id == item.id }) { items[index] = item }
            }
        }
        for attachment in message.inline { await bring(attachment) }
    }

    func beginEditing(_ words: String) {
        stopWaiting()
        if aside == nil { aside = (text, items) }
        note = nil
        set(ComposerText(words))
        items = []
    }

    private func following(_ draft: (text: ComposerText, items: [ComposerItem]), _ message: Pending)
        -> (text: ComposerText, items: [ComposerItem]) {
        let later = text.behind(message.text) ?? text
        return (ComposerText(draft.text.parts + later.parts), draft.items + items.filter { !message.tiles.contains($0.id) })
    }

    func endEditing(keepingChanges: Bool = false) {
        guard var aside else { return }
        if keepingChanges {
            let divider: [ComposerText.Part] = aside.text.isBlank || text.isBlank ? [] : [.words("\n\n")]
            aside = (ComposerText(text.parts + divider + aside.text.parts), items + aside.items)
        } else if isDelivering, let pending { aside = following(aside, pending) }
        self.aside = nil
        if unfinishedEdit != nil {
            unfinishedEdit = nil
            keep(nil)
        }
        stopWaiting()
        note = nil
        set(aside.text)
        items = aside.items
    }

    var isChanging: Bool { aside != nil }

    /// Words and files of a message that didn't go, before what is written here.
    func restore(_ words: String, _ attachments: [PromptAttachment]) {
        restore(ComposerText(words))
        let known = Set(items.map(\.id))
        for attachment in attachments where !known.contains(attachment.id) {
            if let item = ComposerItem(attachment) {
                items.append(withPicture(item))
            } else if let held = hold(attachment) {
                Task { await fill(held) }
            }
        }
    }

    func returnWords(_ words: ComposerText) {
        if text.behind(words) == nil { restore(words) }
    }

    private func restore(_ words: ComposerText) {
        guard !words.isBlank else { return }
        set(text.isBlank ? words : ComposerText(words.parts + [.words("\n\n")] + text.parts))
    }

    /// The copy on this iPhone is there until the next launch, and with it the picture.
    private func withPicture(_ item: ComposerItem) -> ComposerItem {
        var item = item
        if item.file == nil, let url = files.url(item.id, in: key), FileManager.default.fileExists(atPath: url.path) {
            item.file = item.id
        }
        return item
    }

    /// A photo or text that stands in the message itself still has to go to the workspace.
    func bring(_ attachment: PromptAttachment) async {
        if let held = hold(attachment) { await fill(held) }
    }

    // The waiting screen already gave this tile to the chat. Never reserve it again after removal.
    func isPreparing(_ id: String) -> Bool {
        !ended && (items + (aside?.items ?? [])).contains { $0.id == id && $0.state == .preparing }
    }

    func finishImport(_ attachment: PromptAttachment) async {
        guard isPreparing(attachment.id), let held = inlineFile(attachment) else { return }
        var item = held.item
        item.file = item.id
        item.state = .waiting
        pendingImports[item.id] = attachment
        do {
            // Publish the metadata before the atomic byte write so a failed draft save is recoverable.
            try await files.saveSource(item, in: key)
            guard pendingImports[item.id] != nil else { return }
            try await files.write(held.bytes, as: item.id, in: key)
        } catch {
            return keepForRetry(item.id) { await $0.finishImport(attachment) }
        }
        pendingImports[item.id] = nil
        place(item)
        if !ended { await save() }
    }

    /// Its place in the field is there at once, so the message can't go without it.
    private func hold(_ attachment: PromptAttachment) -> (item: ComposerItem, bytes: Data)? {
        guard let held = inlineFile(attachment) else { return nil }
        return items.contains(where: { $0.id == held.item.id }) || hold(held.item) ? held : nil
    }

    // A draft copy can be in progress when a follow-up is sent. The queue now owns
    // its uploads, so removing the old draft tiles must not cancel them.
    func admitted(_ upload: WaitingUpload) {
        let ids = Set(upload.items.map(\.id))
        if items.contains(where: { ids.contains($0.id) }) { clearSent(upload.text, upload.items, changing: false) }
    }

    // The queue owns these copies directly. They never appear in the next draft.
    func stage(_ message: PendingMessage, options: SendOptions) async throws -> WaitingUpload {
        var staged: [ComposerItem] = []
        for item in message.sharedFiles {
            guard !ended else { throw SendError.notSaved }
            try await files.stageSharedFile(item, in: key)
            staged.append(item)
        }
        for file in message.attachments {
            guard !ended, let held = inlineFile(file) else { throw SendError.notSaved }
            try await files.write(held.bytes, as: file.id, in: key)
            var item = held.item
            item.file = item.id
            item.state = .waiting
            staged.append(item)
        }
        var upload = WaitingUpload(target: .message, text: ComposerText(message.text), items: staged, agent: options.agent,
                                   model: options.model, effort: options.effort, speed: options.speed,
                                   permissionMode: options.permissionMode, preamble: nil, firstMessageID: message.id)
        upload.stopCountAtTap = sender?.lastStopCount
        return upload
    }

    private func inlineFile(_ attachment: PromptAttachment) -> (item: ComposerItem, bytes: Data)? {
        let bytes: Data
        switch attachment.content {
        case .image(let data, _): bytes = data
        case .text(let words): bytes = Data(words.utf8)
        case .reference: return nil
        }
        let isPicture = attachment.mimeType.hasPrefix("image/")
        let item = ComposerItem(id: attachment.id, kind: isPicture ? .photo : .file, name: attachment.name,
                                detail: ComposerIntake.size(bytes.count), mimeType: attachment.mimeType, size: bytes.count)
        return (item, bytes)
    }

    private func fill(_ held: (item: ComposerItem, bytes: Data)) async {
        var item = held.item
        do {
            try await files.write(held.bytes, as: item.id, in: key)
            item.file = item.id
            item.state = .waiting
        } catch { item.state = .notFound }
        place(item)
    }

    func finishRecording() async {
        await recording?.value
        stopWaiting()
    }

    /// Close keeps the local copies here. The queue can let go only once the draft is on disk.
    func keepAsDraft(_ messages: [WaitingUpload]) async throws {
        await load()
        guard !ended, !isChanging else { throw SendError.notSaved }
        stopWaiting()
        var draft = ComposerDraft(text: text, items: items, changedAt: now())
        for message in messages.reversed() {
            if !message.text.isBlank {
                draft.text = draft.text.isBlank ? message.text : ComposerText(message.text.parts + [.words("\n\n")] + draft.text.parts)
            }
            draft.items.insert(contentsOf: message.items, at: 0)
        }
        try await files.save(draft, for: key)
        guard !ended else { return }
        for message in messages.reversed() {
            restore(message.text)
            items.insert(contentsOf: message.items, at: 0)
        }
    }

    func resumeFiles(_ items: [ComposerItem]) async {
        await uploads.add(items, fromDraft: true)
        listen()
    }

    func retryFiles() async {
        listen()
        await uploads.workspaceAwake()
        await uploads.connectionReturned()
    }

    func releaseFiles(_ sources: [ComposerItem]) async {
        for item in sources where !items.contains(where: { $0.id == item.id }) {
            await uploads.cancel(item.id)
            if let file = item.file { try? await files.delete(file, in: key) }
        }
        listen()
    }

    func editingUpload(_ upload: WaitingUpload) {
        beginEditing(upload.text.copied)
        set(upload.text)
        items = upload.items
    }

    // MARK: The workspace

    /// Listens to the workspace only while a file waits for it. It never wakes a sleeping one.
    private func listen() {
        let queued = sender?.queue.entries.compactMap { $0.needsFiles ? $0.upload : nil }.flatMap(\.items) ?? []
        let waiting = !ended && !isStill && (items + (aside?.items ?? []) + queued).contains { item in
            switch item.state {
            case .waiting, .uploading: true
            default: false
            }
        }
        guard waiting else {
            listening?.cancel()
            listening = nil
            return
        }
        guard listening == nil, let bridge else { return }
        listening = Task { [weak self] in
            let news = await bridge.news()
            for await one in news {
                guard let self else { return }
                guard case .connected = one else { continue }
                await self.uploads.connectionReturned()
                await self.uploads.workspaceAwake()
            }
            // The bridge was refused and ended the news: the next retry listens again.
            guard !Task.isCancelled else { return }
            self?.listening = nil
        }
    }
}

#if DEBUG
extension ComposerModel {
    /// For a sample: shows this, and nothing goes up.
    func show(_ words: ComposerText, _ items: [ComposerItem], waits: [String: AttachmentUpdate.Wait] = [:]) {
        isStill = true
        set(words)
        self.items = items
        self.waits = waits
    }
}
#endif

extension AttachmentRequestError {
    init(_ failure: WorkspaceRequestFailure) {
        self = switch failure {
        case .asleep: .asleep
        case .refused(let code, let message): .refused(code: code, message: message)
        case .noAnswer(mayHaveRun: true): .closed
        case .noAnswer(mayHaveRun: false), .unavailable: .offline
        }
    }
}
