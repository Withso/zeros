import Foundation

/// Why a request got no answer that says the file is fine. The app's live connection tells them apart.
public enum AttachmentRequestError: Error, Sendable, Equatable {
    /// The workspace sleeps, and nothing here wakes it.
    case asleep
    /// There is no connection, so the request never left.
    case offline
    /// The connection closed or no answer came in time: the workspace may have taken it all the same.
    case closed
    /// The workspace's own answer.
    case refused(code: String, message: String)
}

/// Where one item stands now. Each one tells all there is to tell, so only an item's newest counts.
public struct AttachmentUpdate: Sendable, Equatable, Identifiable {
    public enum Wait: Sendable, Equatable { case connection, workspace }

    public let id: String
    public let state: ComposerItem.State
    /// What a waiting item waits for; nil while it only waits for its turn.
    public let waitsFor: Wait?

    public init(id: String, state: ComposerItem.State, waitsFor: Wait? = nil) {
        self.id = id
        self.state = state
        self.waitsFor = waitsFor
    }
}

public struct AttachmentProgress: Sendable, Equatable {
    public let title: String
    public let sent: Int
    public let total: Int
}

/// Optional system time for a transfer the person started. Only the workspace can confirm progress.
@MainActor public protocol AttachmentActivity: Sendable {
    func progress(_ batch: AttachmentProgress)
    func finish(_ success: Bool)
}

/// Brings what one chat's message carries into its workspace, with the Mac's `attachment.write`: two files at a time in
/// the order you added them, each a piece at a time. It goes on when you leave the chat. A connection that drops costs
/// no more than the piece on its way: a supporting workspace reports how many bytes it still holds.
public actor AttachmentUploads {
    /// How long the Mac waits for an answer too.
    static let timeout: Duration = .seconds(60)
    /// Before the second try and before the third.
    static let pauses: [Duration] = [.seconds(1), .seconds(3)]
    static let updateEvery: Duration = .milliseconds(100)

    private let chat: ChatCacheKey
    private let files: AttachmentFiles
    private let request: @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                                 _ timeout: Duration) async throws -> CloudJSONValue
    private let begin: (@MainActor @Sendable (AttachmentProgress, @escaping @Sendable (Bool) async -> Void) -> (any AttachmentActivity)?)?
    private let updated: @Sendable (AttachmentUpdate) async -> Void
    private let now: @Sendable () -> ContinuousClock.Instant
    private let sleep: @Sendable (Duration) async throws -> Void

    /// In the order they were added.
    private var jobs: [Job] = []
    private var activityID: UUID?
    private var activity: (any AttachmentActivity)?
    private var suspended = false
    private var sending: Set<String> = []
    private var covered: Set<String> = []
    private var lastProgress: AttachmentProgress?
    /// Why nothing goes up now, until the app says it can.
    private var blocked: AttachmentUpdate.Wait?
    /// Counts what the app said, so a try that began before the good news doesn't wait for news that already came.
    private var news = 0
    private var outbox: [AttachmentUpdate] = []
    private var delivering: Task<Void, Never>?

    /// One item on its way. Only this actor touches it.
    private final class Job {
        let item: ComposerItem
        var state: ComposerItem.State = .waiting
        /// Tries in a row that got no further.
        var tries = 0
        /// Where the workspace may stand in this file: two places once an answer was lost, none when it holds nothing.
        /// While there are any, the workspace is asked first whether the whole file is there.
        var places: Set<Int>
        /// How much of it the workspace has, once this try knows.
        var received: Int?
        var furthest = -1
        var updatedAt: ContinuousClock.Instant?
        var digest: String?
        var legacy = false
        var mayBeSaved = false
        var cancelled = false
        var task: Task<Void, Never>?

        init(_ item: ComposerItem, places: Set<Int>) {
            self.item = item
            self.places = places
        }
    }

    /// Another try can't change this.
    private struct Final: Error { let state: ComposerItem.State }

    /// `request` is one WORKSPACE_REQUEST over the live connection. It throws an `AttachmentRequestError`; any other
    /// error counts as `closed`. `updated` gets every change, one at a time and in order.
    public init(chat: ChatCacheKey, files: AttachmentFiles,
                request: @escaping @Sendable (_ op: String, _ params: [String: CloudJSONValue],
                                     _ timeout: Duration) async throws -> CloudJSONValue,
                now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                begin: (@MainActor @Sendable (AttachmentProgress, @escaping @Sendable (Bool) async -> Void) -> (any AttachmentActivity)?)? = nil,
                updated: @escaping @Sendable (AttachmentUpdate) async -> Void) {
        self.chat = chat
        self.files = files
        self.request = request
        self.now = now
        self.sleep = sleep
        self.begin = begin
        self.updated = updated
    }

    // MARK: What the app says

    /// Takes these after the ones already here. `fromDraft`: an earlier launch may have sent them, so the workspace is
    /// asked before anything goes. One that is already here only tells again how it stands.
    public func add(_ items: [ComposerItem], fromDraft: Bool = false) async {
        for item in items {
            if let known = job(item.id) {
                tell(known)
                continue
            }
            switch item.state {
            case .uploaded, .tooLarge, .notAllowed, .notFound: continue
            case .preparing, .waiting, .uploading, .failed: break
            }
            // One you took away a moment ago may have arrived all the same.
            let known = fromDraft || jobs.contains { $0.item.id == item.id }
            let job = Job(item, places: known ? [0] : [])
            job.mayBeSaved = known
            if item.state == .failed { job.state = .failed }
            if item.size > AttachmentPolicy.maxBytes { job.state = .tooLarge }
            jobs.append(job)
            tell(job)
        }
        await updateActivity(starting: !fromDraft)
        start()
    }

    /// Until a send is accepted, the same task also covers the wait for its receipt.
    public func sending(_ ids: Set<String>, userInitiated: Bool = false) async {
        sending = ids
        if userInitiated { suspended = false }
        await updateActivity(starting: userInitiated)
        start()
    }

    /// Try again, for one that failed.
    public func retry(_ id: String) async {
        if let job = job(id), job.state == .failed {
            job.tries = 0
            job.mayBeSaved = true
            job.places.insert(0)
            job.state = .waiting
            tell(job)
        } else if !suspended { return }
        suspended = false
        await updateActivity(starting: true)
        start()
    }

    /// Forgets an item, whatever became of it. Nothing more is told about it, but for an update already on its way, and
    /// the workspace drops the part it has; a file that arrived stays there. A piece on its way is answered first,
    /// because the workspace refuses to drop a file while it writes one.
    public func cancel(_ id: String) async {
        guard let job = job(id) else { return }
        job.cancelled = true
        outbox.removeAll { $0.id == id }
        job.task?.cancel()
        if job.task == nil, job.places.isEmpty { jobs.removeAll { $0 === job } }
        let unfinished = if case .uploaded = job.state { false } else { true }
        await updateActivity(removed: unfinished)
        start()
    }

    /// The message was sent, or access to the workspace ended.
    public func cancelAll() async {
        await finishActivity(false)
        for job in jobs where !job.cancelled { await cancel(job.item.id) }
    }

    /// Only returning to the foreground resumes work that iOS ended.
    public func foreground() {
        suspended = false
        start()
    }

    private func expire(_ id: UUID, active: Bool) async {
        guard activityID == id else { return }
        if !active {
            suspended = true
            for job in jobs where !job.cancelled { job.task?.cancel() }
        }
        await finishActivity(false)
    }

    private func finishActivity(_ success: Bool) async {
        let ending = activity
        activity = nil
        activityID = nil
        covered.removeAll()
        lastProgress = nil
        await ending?.finish(success)
    }

    private func updateActivity(starting: Bool = false, removed: Bool = false) async {
        guard let begin, !suspended, starting || activityID != nil else { return }
        let pending = jobs.filter { job in
            guard !job.cancelled else { return false }
            switch job.state {
            case .waiting, .uploading: return true
            default: return false
            }
        }
        if activityID == nil {
            guard pending.contains(where: { $0.item.size > AttachmentPolicy.pieceBytes }) else { return }
            let id = UUID()
            activityID = id
            let first = progress(of: pending)
            let granted = await begin(first) { [weak self] active in await self?.expire(id, active: active) }
            guard activityID == id else {
                await granted?.finish(false)
                return
            }
            guard let granted else { return await finishActivity(false) }
            activity = granted
            // The main actor may have admitted another file or removed one during registration.
            return await updateActivity()
        }
        guard let activity else { return }
        covered.formUnion(pending.map { $0.item.id })
        let batch = jobs.filter { !$0.cancelled && covered.contains($0.item.id) }
        let waitingForReceipt = batch.contains { job in
            if case .uploaded = job.state { return sending.contains(job.item.id) }
            return false
        }
        if pending.isEmpty && !waitingForReceipt {
            let complete = batch.allSatisfy { if case .uploaded = $0.state { true } else { false } }
            return await finishActivity(complete && !removed)
        }
        let current = progress(of: batch)
        guard current != lastProgress else { return }
        lastProgress = current
        await activity.progress(current)
    }

    private func progress(of batch: [Job]) -> AttachmentProgress {
        let total = batch.reduce(0) { $0 + $1.item.size }
        let sent = batch.reduce(0) { bytes, job in
            if case .uploaded = job.state { return bytes + job.item.size }
            return bytes + (job.received ?? 0)
        }
        return AttachmentProgress(title: batch.count == 1 ? batch[0].item.name : "\(batch.count) files",
                                  sent: sent, total: total)
    }

    /// The live connection is up again.
    public func connectionReturned() { unblock(.connection) }

    public func workspaceAwake() { unblock(.workspace) }

    private func unblock(_ wait: AttachmentUpdate.Wait) {
        news += 1
        guard blocked == wait else { return }
        blocked = nil
        for job in jobs where job.state == .waiting { tell(job) }
        start()
    }

    private func job(_ id: String) -> Job? { jobs.first { $0.item.id == id && !$0.cancelled } }

    // MARK: One file

    private func start() {
        guard blocked == nil, !suspended, activityID == nil || activity != nil else { return }
        for job in jobs where job.task == nil && (job.cancelled || job.state == .waiting) {
            let going = jobs.filter { $0.task != nil }
            guard going.count < AttachmentPolicy.uploadsAtOnce else { return }
            // One that was taken away and added again starts once the first has gone.
            guard !going.contains(where: { $0.item.id == job.item.id }) else { continue }
            job.task = Task {
                await run(job)
                await updateActivity()
                job.task = nil
                if job.cancelled { jobs.removeAll { $0 === job } }
                start()
            }
        }
    }

    private func run(_ job: Job) async {
        while !Task.isCancelled && !job.cancelled {
            let heard = news
            do {
                let place = try await upload(job)
                if !job.cancelled { try Task.checkCancellation() }
                job.places = []
                guard !job.cancelled else { return }
                job.state = place
                return tell(job)
            } catch where Task.isCancelled {
                break
            } catch let end as Final {
                job.state = end.state
                tell(job)
                break
            } catch AttachmentRequestError.offline {
                if heard == news { return wait(job, for: .connection) }
            } catch AttachmentRequestError.asleep {
                if heard == news { return wait(job, for: .workspace) }
            } catch {
                job.tries += 1
                guard job.tries <= Self.pauses.count else {
                    job.state = .failed
                    tell(job)
                    break
                }
                try? await sleep(Self.pauses[job.tries - 1])
            }
        }
        if Task.isCancelled && !job.cancelled {
            job.state = .waiting
            return tell(job)
        }
        // A retry can still use a verified partial. Only removing the tile abandons it.
        guard !job.places.isEmpty, job.cancelled || job.digest == nil else { return }
        job.places = []
        _ = try? await ask(job, ["abort": .bool(true)])
    }

    private func wait(_ job: Job, for wait: AttachmentUpdate.Wait) {
        let before = blocked
        blocked = wait
        job.state = .waiting
        for other in jobs where other.state == .waiting && (other === job || before != wait) { tell(other) }
    }

    /// One try. Returns where the file lies in the workspace.
    private func upload(_ job: Job) async throws -> ComposerItem.State {
        guard let name = job.item.file else { throw Final(state: .notFound) }
        let file: AttachmentFile
        do {
            file = try await files.open(name, in: chat)
        } catch AttachmentFilesError.notFound {
            throw Final(state: .notFound)
        }
        // The file says how large it is; the item was only told.
        guard file.size <= AttachmentPolicy.maxBytes else { throw Final(state: .tooLarge) }
        job.received = nil
        job.updatedAt = nil
        if file.size > AttachmentPolicy.pieceBytes, !job.legacy {
            if job.digest == nil { job.digest = try await file.sha256() }
            try Task.checkCancellation()
            do {
                if let place = try await ask(job, ["probe": true, "totalBytes": .integer(Int64(file.size))]) {
                    return place
                }
            } catch AttachmentRequestError.refused("CLOUD_V2_UNSUPPORTED", _),
                    AttachmentRequestError.refused("ATTACHMENT_INVALID", "Invalid cloud attachment transfer.") {
                // Older workers reject the probe before writing. Keep their original transfer protocol.
                job.digest = nil
                job.legacy = true
            }
        }
        // A worker can lose its short-lived receipt while the finished file is still there.
        if job.digest != nil, job.received == 0, job.mayBeSaved,
           let place = try await find(job, size: file.size) { return place }
        if job.digest == nil {
            if !job.places.isEmpty, let place = try await find(job, size: file.size) { return place }
            job.places.remove(file.size)
        }
        while true {
            try Task.checkCancellation()
            if let place = try await step(job, file) { return place }
        }
    }

    /// Nil when the workspace doesn't have it.
    private func find(_ job: Job, size: Int) async throws -> ComposerItem.State? {
        do {
            return try await ask(job, ["resolve": .bool(true)], expected: size)
        } catch AttachmentRequestError.refused("ATTACHMENT_UNAVAILABLE", _) {
            return nil
        }
    }

    /// The next piece. After a lost answer nobody knows whether the piece before it arrived, so this one goes from the
    /// furthest place. The workspace refuses a piece that doesn't start where it stands, and only then one goes from an
    /// earlier place, or the file from its beginning.
    private func step(_ job: Job, _ file: AttachmentFile) async throws -> ComposerItem.State? {
        if let received = job.received {
            return try await send(job, file, at: received, count: min(AttachmentPolicy.pieceBytes, file.size - received))
        }
        if let place = job.places.max(), place > 0 {
            do {
                return try await send(job, file, at: place, count: min(AttachmentPolicy.pieceBytes, file.size - place))
            } catch let error as AttachmentRequestError where error.isMisplaced {
                return nil
            }
        }
        if !job.places.isEmpty {
            _ = try await ask(job, ["abort": .bool(true)])
            job.places = []
        }
        // Without bytes, as on the Mac: a file the workspace won't have is refused before any of it goes.
        return try await send(job, file, at: 0, count: 0)
    }

    private func send(_ job: Job, _ file: AttachmentFile, at offset: Int,
                      count: Int) async throws -> ComposerItem.State? {
        let piece = try file.read(at: offset, count: count)
        guard piece.count == count else { throw AttachmentFilesError.failed }
        let before = job.places
        let end = offset + count
        job.places.insert(end)
        if end == file.size { job.mayBeSaved = true }
        let place: ComposerItem.State?
        do {
            place = try await ask(job, ["offset": .integer(Int64(offset)), "totalBytes": .integer(Int64(file.size)),
                                        "base64": .string(piece.base64EncodedString())], expected: end)
        } catch AttachmentRequestError.refused("ATTACHMENT_INVALID", let message)
            where end == file.size && message == "An attachment already exists at this path. Resolve it before uploading again." {
            try Task.checkCancellation()
            guard let saved = try await find(job, size: file.size) else { throw AttachmentRequestError.closed }
            return saved
        } catch let error as AttachmentRequestError where error.isMisplaced {
            job.places = before.subtracting([offset])
            throw error
        }
        // Saved exactly when its last byte is there.
        guard (place != nil) == (end == file.size) else { throw AttachmentRequestError.closed }
        await progress(job, end, total: file.size)
        return place
    }

    private func progress(_ job: Job, _ end: Int, total: Int) async {
        job.places = [end]
        job.received = end
        if end > job.furthest {
            job.furthest = end
            job.tries = 0
        }
        job.state = .uploading(sent: end)
        let time = now()
        if end == total || job.updatedAt.map({ time - $0 >= Self.updateEvery }) ?? true {
            job.updatedAt = time
            tell(job)
            await updateActivity()
        }
    }

    /// Where the file lies, or nil when the workspace waits for more of it. The upload goes by the item's own id, so a
    /// later launch can still end what this one left there.
    private func ask(_ job: Job, _ more: [String: CloudJSONValue],
                     expected: Int? = nil) async throws -> ComposerItem.State? {
        let item = job.item, request = request
        var params: [String: CloudJSONValue] = [
            "attachmentId": .string(item.id), "uploadId": .string(item.id), "filename": .string(item.name),
            "mimeType": .string(item.mimeType),
        ].merging(more) { $1 }
        if let digest = job.digest, more["resolve"] == nil {
            var resume: [String: CloudJSONValue] = ["sha256": .string(digest)]
            resume["probe"] = params.removeValue(forKey: "probe")
            resume["chunk"] = params.removeValue(forKey: "base64")
            params["resume"] = .object(resume)
        } else if params["base64"] == nil {
            params["base64"] = ""
        }
        do {
            // A task of its own: cancelling the item never cuts off a request the workspace is already working on.
            let answer = try await Task { try await request("attachment.write", params, Self.timeout) }.value
            if !job.cancelled { try Task.checkCancellation() }
            guard case .object(let fields) = answer else { throw AttachmentRequestError.closed }
            if more["resolve"] != nil, let expected, fields["bytes"] != .integer(Int64(expected)) {
                throw Final(state: .failed)
            }
            if job.digest != nil, case .integer(let total) = more["totalBytes"] {
                guard case .integer(let bytes) = fields["bytes"], (0...total).contains(bytes),
                      (fields["pending"] == .bool(true)) == (bytes < total) else { throw AttachmentRequestError.closed }
                if let expected {
                    guard bytes == expected else { throw AttachmentRequestError.closed }
                } else if bytes < total {
                    await progress(job, Int(bytes), total: Int(total))
                }
            }
            guard fields["pending"] != .bool(true) else { return nil }
            guard case .string(let path)? = fields["relativePath"], !path.isEmpty,
                  case .string(let absolutePath)? = fields["absolutePath"], !absolutePath.isEmpty else {
                throw AttachmentRequestError.closed
            }
            return .uploaded(path: path, absolutePath: absolutePath)
        } catch let error as AttachmentRequestError {
            guard let state = error.outcome else { throw error }
            throw Final(state: state)
        }
    }

    // MARK: What the app hears

    private func tell(_ job: Job) {
        guard !job.cancelled else { return }
        let update = AttachmentUpdate(id: job.item.id, state: job.state,
                                      waitsFor: job.state == .waiting ? blocked : nil)
        // While the app is busy only the newest progress of an item waits for it.
        if case .uploading = job.state, let last = outbox.lastIndex(where: { $0.id == update.id }),
           case .uploading = outbox[last].state {
            outbox[last] = update
        } else {
            outbox.append(update)
        }
        guard delivering == nil else { return }
        delivering = Task {
            while !outbox.isEmpty { await updated(outbox.removeFirst()) }
            delivering = nil
        }
    }

    /// Finishes once nothing is on its way and the app has heard everything.
    func settled() async {
        while true {
            if let task = jobs.lazy.compactMap(\.task).first {
                await task.value
            } else if let delivering {
                await delivering.value
            } else {
                return
            }
        }
    }
}

extension AttachmentRequestError {
    // The workspace answers nearly every refusal with one code, ATTACHMENT_INVALID, so only its words tell them apart.

    /// The refusals another try can't change.
    fileprivate var outcome: ComposerItem.State? {
        guard case .refused(_, let message) = self else { return nil }
        if message.contains("500 MB attachment limit") { return .tooLarge }
        if message.contains("aren't supported") { return .notAllowed }
        return nil
    }

    /// The piece doesn't start where the workspace stands in the file, or it holds nothing of it.
    fileprivate var isMisplaced: Bool {
        guard case .refused(_, let message) = self else { return false }
        return message.contains("Unexpected attachment offset")
    }
}
