import Foundation
import Testing
@testable import ZerosCore

private let mebibyte = 1024 * 1024

/// A workspace that takes files by the rules of the program that runs in it, in the same order and with the same words.
private actor FakeWorkspace {
    enum Step: Hashable { case resolve, start, piece(Int), abort }
    struct Call: Hashable {
        let id: String
        let step: Step
    }
    enum Fault {
        /// It never gets there, or this is the answer.
        case error(AttachmentRequestError)
        /// It gets there, and its answer doesn't come back.
        case lost
    }
    private struct Upload {
        let filename: String
        let mimeType: String
        let total: Int
        var bytes = Data()
        var busy = false
    }

    private let clock: FakeClock
    private(set) var calls: [Call] = []
    /// What it refused to do, in its own words.
    private(set) var refusals: [String] = []
    private(set) var saved: [String: Data] = [:]
    private var uploads: [String: Upload] = [:]
    /// The most files it held half done at once.
    private(set) var most = 0
    private var away: AttachmentRequestError?
    private var faults: [Call: [Fault]] = [:]
    private var gates = Set<Call>()
    private var held: [Call: CheckedContinuation<Void, Never>] = [:]

    init(clock: FakeClock) { self.clock = clock }

    var unfinished: Set<String> { Set(uploads.keys) }
    func steps(_ id: String) -> [Step] { calls.filter { $0.id == id }.map(\.step) }
    func path(_ id: String, _ filename: String) -> String { ".context/attachments/\(id)/\(filename)" }

    func fail(_ id: String, _ step: Step, _ given: Fault...) {
        faults[Call(id: id, step: step), default: []] += given
    }
    func leave(_ error: AttachmentRequestError?) { away = error }
    /// It went to sleep, or its worker started again: what it held half done is gone.
    func forgetUploads() { uploads = [:] }
    func put(_ data: Data, at path: String) { saved[path] = data }

    /// The next one like this waits in the workspace's hands until `release`.
    func hold(_ id: String, _ step: Step) { gates.insert(Call(id: id, step: step)) }
    func release(_ id: String, _ step: Step) {
        let call = Call(id: id, step: step)
        gates.remove(call)
        held.removeValue(forKey: call)?.resume()
    }
    func reached(_ id: String, _ step: Step) async {
        while held[Call(id: id, step: step)] == nil { await Task.yield() }
    }
    private func pass(_ call: Call) async {
        guard gates.contains(call) else { return }
        await withCheckedContinuation { held[call] = $0 }
    }

    func answer(_ op: String, _ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
        guard op == "attachment.write", case .string(let id)? = params["attachmentId"] else {
            throw AttachmentRequestError.refused(code: "VALIDATION_FAILED", message: "Invalid attachmentId.")
        }
        // This workspace predates verified resume.
        if params["resume"] != nil {
            throw AttachmentRequestError.refused(code: "CLOUD_V2_UNSUPPORTED", message: "Reconnect to resume this upload.")
        }
        let step: Step
        if params["resolve"] == .bool(true) {
            step = .resolve
        } else if params["abort"] == .bool(true) {
            step = .abort
        } else if params["base64"] != .string(""), case .integer(let offset)? = params["offset"] {
            step = .piece(Int(offset))
        } else {
            step = .start
        }
        let call = Call(id: id, step: step)
        calls.append(call)
        clock.advance()
        var lost = false
        if var waiting = faults[call], !waiting.isEmpty {
            let fault = waiting.removeFirst()
            faults[call] = waiting
            switch fault {
            case .error(let error):
                await pass(call)
                // A piece it failed to write takes the whole file with it.
                if case .refused = error { uploads[id] = nil }
                throw error
            case .lost: lost = true
            }
        }
        if let away { throw away }
        do {
            let answer = try await write(id, call, params)
            if lost { throw AttachmentRequestError.closed }
            return answer
        } catch let error as AttachmentRequestError {
            if case .refused(_, let message) = error { refusals.append(message) }
            throw error
        }
    }

    private func invalid(_ message: String) -> AttachmentRequestError {
        .refused(code: "ATTACHMENT_INVALID", message: message)
    }

    private func write(_ attachmentID: String, _ call: Call,
                       _ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
        guard case .string(let filename)? = params["filename"], case .string(let mimeType)? = params["mimeType"],
              case .string(let base64)? = params["base64"], !filename.isEmpty, !mimeType.isEmpty else {
            throw AttachmentRequestError.refused(code: "VALIDATION_FAILED", message: "Invalid filename.")
        }
        let path = path(attachmentID, filename)
        if call.step == .resolve {
            await pass(call)
            guard let bytes = saved[path] else {
                let message = "The saved attachment is not available — attach it again."
                throw AttachmentRequestError.refused(code: "ATTACHMENT_UNAVAILABLE", message: message)
            }
            return there(path, mimeType, bytes.count)
        }
        guard case .string(let id)? = params["uploadId"] else { throw invalid("Invalid upload identity.") }
        if let upload = uploads[id], upload.filename != filename || upload.mimeType != mimeType {
            throw invalid("Attachment metadata changed.")
        }
        if uploads[id]?.busy == true { throw invalid("The attachment upload is busy.") }
        if call.step == .abort {
            uploads[id] = nil
            return more(mimeType, 0)
        }
        guard case .integer(let total)? = params["totalBytes"], case .integer(let offset)? = params["offset"] else {
            throw invalid("Invalid file size")
        }
        guard total <= 500_000_000 else { throw invalid("File exceeds the 500 MB attachment limit") }
        guard !filename.lowercased().hasSuffix(".zip") else {
            throw invalid("Archives, installers, disk images, and compiled executables aren't supported")
        }
        let stands = uploads[id].map { $0.total == Int(total) && $0.bytes.count == Int(offset) } ?? (offset == 0)
        guard offset >= 0, offset <= total, stands else { throw invalid("Unexpected attachment offset.") }
        guard base64.count <= (mebibyte + 2) / 3 * 4, !base64.isEmpty || offset == 0,
              let chunk = Data(base64Encoded: base64) else { throw invalid("Invalid attachment chunk.") }
        if uploads[id] == nil {
            guard uploads.count < 4 else { throw invalid("Too many attachment uploads. Wait for another to finish.") }
            uploads[id] = Upload(filename: filename, mimeType: mimeType, total: Int(total))
        }
        most = max(most, uploads.count)
        uploads[id]?.busy = true
        await pass(call)
        if Task.isCancelled { refusals.append("The app let go of this request before it was answered.") }
        guard var upload = uploads[id] else { throw invalid("The attachment could not be saved.") }
        guard chunk.count <= mebibyte, Int(offset) + chunk.count <= Int(total) else {
            uploads[id] = nil
            throw invalid("Invalid attachment chunk size.")
        }
        upload.bytes.append(chunk)
        upload.busy = false
        guard upload.bytes.count == Int(total) else {
            uploads[id] = upload
            return more(mimeType, upload.bytes.count)
        }
        uploads[id] = nil
        guard saved[path] == nil else {
            throw invalid("An attachment already exists at this path. Resolve it before uploading again.")
        }
        saved[path] = upload.bytes
        return there(path, mimeType, upload.bytes.count)
    }

    private func more(_ mimeType: String, _ bytes: Int) -> CloudJSONValue {
        .object(["absolutePath": .string(""), "relativePath": .string(""), "mimeType": .string(mimeType),
                 "bytes": .integer(Int64(bytes)), "pending": .bool(true)])
    }

    private func there(_ path: String, _ mimeType: String, _ bytes: Int) -> CloudJSONValue {
        .object(["absolutePath": .string("/work/repo/" + path), "relativePath": .string(path),
                 "mimeType": .string(mimeType), "bytes": .integer(Int64(bytes))])
    }
}

/// Every request takes `step`, and a pause takes no time.
private final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    private let step: Duration
    private var time = ContinuousClock.now
    private var slept: [Duration] = []

    init(step: Duration = .milliseconds(200)) { self.step = step }

    var now: ContinuousClock.Instant { lock.withLock { time } }
    var pauses: [Duration] { lock.withLock { slept } }
    func advance() { lock.withLock { time += step } }
    func pause(_ duration: Duration) { lock.withLock { slept.append(duration) } }
}

private actor Heard {
    private(set) var all: [AttachmentUpdate] = []
    func hear(_ update: AttachmentUpdate) { all.append(update) }
    func states(_ id: String) -> [ComposerItem.State] { all.filter { $0.id == id }.map(\.state) }
    func last(_ id: String) -> AttachmentUpdate? { all.last { $0.id == id } }
}

@Suite(.timeLimit(.minutes(1)))
struct AttachmentUploadsTests {
    /// One chat on this iPhone and its workspace.
    private final class Bench: Sendable {
        let chat = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                workspaceID: "workspace", chatID: "chat")
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let files: AttachmentFiles
        let clock: FakeClock
        let workspace: FakeWorkspace
        let heard = Heard()

        init(step: Duration = .milliseconds(200)) {
            files = AttachmentFiles(directory: root)
            clock = FakeClock(step: step)
            workspace = FakeWorkspace(clock: clock)
        }

        deinit { try? FileManager.default.removeItem(at: root) }

        func uploads() -> AttachmentUploads {
            AttachmentUploads(chat: chat, files: files,
                              request: { [workspace] op, params, _ in try await workspace.answer(op, params) },
                              now: { [clock] in clock.now }, sleep: { [clock] in clock.pause($0) },
                              updated: { [heard] in await heard.hear($0) })
        }

        func item(_ id: String, _ data: Data, name: String? = nil) async throws -> ComposerItem {
            try await files.write(data, as: id, in: chat)
            return ComposerItem(id: id, kind: .file, name: name ?? id + ".bin", detail: "",
                                mimeType: "application/octet-stream", size: data.count, file: id)
        }

        func items(_ ids: String..., data: Data = Data(count: 10)) async throws -> [ComposerItem] {
            var items: [ComposerItem] = []
            for id in ids { items.append(try await item(id, data)) }
            return items
        }

        func saved(_ id: String) async -> Data? { await workspace.saved[workspace.path(id, id + ".bin")] }
        func there(_ id: String) async -> ComposerItem.State {
            let path = await workspace.path(id, id + ".bin")
            return .uploaded(path: path, absolutePath: "/work/repo/" + path)
        }
    }

    /// Bytes that differ from one piece to the next.
    private func bytes(_ count: Int) -> Data {
        let block = Data((0..<65_521).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ $0 >> 7) })
        var data = Data(capacity: count + block.count)
        while data.count < count { data.append(block) }
        return Data(data.prefix(count))
    }

    @MainActor private final class Transfer: AttachmentActivity {
        var expire: (@Sendable (Bool) async -> Void)?
        var reported: [Int] = []
        var batches: [AttachmentProgress] = []
        var starts = 0
        var foreground = false
        var finished: [Bool] = []
        var probes = 0
        var offsets: [Int] = []
        var received = 0

        func progress(_ batch: AttachmentProgress) {
            if reported.last != batch.sent { reported.append(batch.sent) }
            batches.append(batch)
        }
        func finish(_ success: Bool) { finished.append(success) }

        var resolved = 0
        var conflict = false
        var short = false

        func finalReply(_ params: [String: CloudJSONValue], size: Int) async throws -> CloudJSONValue {
            let saved: CloudJSONValue = ["bytes": .integer(Int64(short ? size - 1 : size)),
                                         "relativePath": "one.bin", "absolutePath": "/w/one.bin"]
            if params["resolve"] == true {
                #expect(params["resume"] == nil && params["base64"] == "")
                resolved += 1
                return saved
            }
            guard case .object(let resume) = params["resume"] else { throw AttachmentRequestError.closed }
            if resume["probe"] == true {
                probes += 1
                return ["pending": true, "bytes": 0]
            }
            guard case .integer(let offset) = params["offset"] else { throw AttachmentRequestError.closed }
            offsets.append(Int(offset))
            if offset == 0 { return ["pending": true, "bytes": .integer(Int64(mebibyte))] }
            if conflict {
                throw AttachmentRequestError.refused(code: "ATTACHMENT_INVALID",
                    message: "An attachment already exists at this path. Resolve it before uploading again.")
            }
            await expire?(foreground)
            return saved
        }

        func answer(_ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
            if params["resolve"] == true {
                throw AttachmentRequestError.refused(code: "ATTACHMENT_UNAVAILABLE", message: "The saved attachment is not available — attach it again.")
            }
            guard case .object(let resume) = params["resume"], params["abort"] == nil else {
                Issue.record("Expiration must leave the partial upload intact")
                throw AttachmentRequestError.closed
            }
            if resume["probe"] == true {
                probes += 1
                return ["pending": true, "bytes": .integer(Int64(received))]
            }
            guard case .integer(let offset) = params["offset"], case .string(let encoded) = resume["chunk"],
                  let piece = Data(base64Encoded: encoded) else { throw AttachmentRequestError.closed }
            offsets.append(Int(offset))
            received += piece.count
            if received == mebibyte {
                await expire?(foreground)
                return ["pending": true, "bytes": .integer(Int64(received))]
            }
            return ["bytes": .integer(Int64(received)), "relativePath": "file.bin", "absolutePath": "/work/file.bin"]
        }
    }

    @MainActor @Test func threeFilesShareOneTaskThroughSleepAndAcceptance() async throws {
        let bench = Bench(), transfer = Transfer()
        transfer.foreground = true
        let files = try await bench.items("one", "two", "three", data: bytes(mebibyte + 3))
        await bench.workspace.leave(.asleep)
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { op, params, _ in
            try await bench.workspace.answer(op, params)
        }, now: { bench.clock.now }, begin: { _, expire in
            #expect(transfer.foreground)
            transfer.starts += 1
            transfer.expire = expire
            return transfer
        }, updated: { _ in })
        await uploads.add(Array(files.prefix(2)))
        await uploads.settled()
        #expect(transfer.starts == 1 && transfer.finished.isEmpty)
        await uploads.sending(Set(files.map(\.id)), userInitiated: true)
        transfer.foreground = false
        await uploads.add([files[2]])
        #expect(transfer.batches.last?.title == "3 files")
        #expect(transfer.batches.last?.total == (mebibyte + 3) * 3)
        await bench.workspace.leave(nil)
        await uploads.workspaceAwake()
        await uploads.settled()
        #expect(transfer.starts == 1 && transfer.finished.isEmpty)
        #expect(transfer.batches.last?.sent == (mebibyte + 3) * 3)
        await uploads.sending([])
        await uploads.sending([])
        #expect(transfer.finished == [true])
    }

    @MainActor @Test func sendCanRequestTimeAgainAfterTheFirstRequestWasDenied() async throws {
        let bench = Bench(), transfer = Transfer()
        await bench.workspace.leave(.offline)
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { op, params, _ in
            try await bench.workspace.answer(op, params)
        }, begin: { _, _ in
            transfer.starts += 1
            return transfer.starts == 1 ? nil : transfer
        }, updated: { _ in })
        await uploads.add([try await bench.item("one", bytes(mebibyte + 3))])
        await uploads.settled()
        await uploads.sending(["one"], userInitiated: true)
        #expect(transfer.starts == 2 && transfer.finished.isEmpty)
        await uploads.cancelAll()
        await uploads.settled()
        #expect(transfer.finished == [false])
    }

    @MainActor @Test func anExpiredFinalReplyWaitsForAProbeEvenWhenTheReceiptHasGone() async throws {
        let bench = Bench(), transfer = Transfer()
        let file = try await bench.item("one", bytes(mebibyte + 3))
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            try await transfer.finalReply(params, size: file.size)
        }, sleep: { _ in }, begin: { _, expire in transfer.expire = expire; return transfer },
           updated: { await bench.heard.hear($0) })
        await uploads.add([file])
        await uploads.settled()
        #expect(transfer.finished == [false])
        #expect(await bench.heard.last("one")?.state == .waiting)
        #expect(transfer.probes == 1)
        await uploads.foreground()
        await uploads.settled()
        #expect(transfer.probes == 2 && transfer.offsets == [0, mebibyte])
        #expect(transfer.resolved == 1)
        #expect(await bench.heard.last("one")?.state == .uploaded(path: "one.bin", absolutePath: "/w/one.bin"))
    }

    @MainActor @Test(arguments: [true, false])
    func restoredFilesAndConflictsResolveOnlyAtTheRightSize(restored: Bool) async throws {
        for matches in [true, false] {
            let bench = Bench(), transfer = Transfer()
            let file = try await bench.item("one", bytes(mebibyte + 3))
            transfer.conflict = true
            transfer.short = !matches
            let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
                try await transfer.finalReply(params, size: file.size)
            }, sleep: { _ in }, updated: { await bench.heard.hear($0) })
            await uploads.add([file], fromDraft: restored)
            await uploads.settled()
            let state = await bench.heard.last("one")?.state
            #expect(transfer.resolved == 1)
            #expect(transfer.offsets == (restored ? [] : [0, mebibyte]))
            #expect(state == (matches ? .uploaded(path: "one.bin", absolutePath: "/w/one.bin") : .failed))
        }
    }

    enum AfterExpiration: CaseIterable { case alreadyActive, send, retry }

    @MainActor @Test(arguments: AfterExpiration.allCases)
    func foregroundWorkNeverNeedsATripOutOfTheApp(_ action: AfterExpiration) async throws {
        let bench = Bench(), transfer = Transfer()
        transfer.foreground = action == .alreadyActive
        let file = try await bench.item("file", bytes(mebibyte + 3))
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            try await transfer.answer(params)
        }, sleep: { _ in }, begin: { _, expire in
            transfer.starts += 1
            transfer.expire = expire
            return transfer
        }, updated: { await bench.heard.hear($0) })
        await uploads.add([file])
        await uploads.settled()
        #expect(transfer.finished == [false])
        if action != .alreadyActive {
            #expect(await bench.heard.last("file")?.state == .waiting)
            transfer.foreground = true
            switch action {
            case .send: await uploads.sending(["file"], userInitiated: true)
            case .retry: await uploads.retry("file")
            case .alreadyActive: break
            }
            await uploads.settled()
            await uploads.sending([])
        }
        #expect(transfer.starts == (action == .alreadyActive ? 1 : 2))
        #expect(transfer.probes == (action == .alreadyActive ? 1 : 2))
        #expect(transfer.offsets == [0, mebibyte])
        #expect(await bench.heard.last("file")?.state == .uploaded(path: "file.bin", absolutePath: "/work/file.bin"))
    }

    @MainActor @Test func expirationLeavesThePartUntilThePhoneComesBack() async throws {
        let bench = Bench(), transfer = Transfer()
        let item = try await bench.item("file", bytes(mebibyte + 3))
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            bench.clock.advance()
            return try await transfer.answer(params)
        }, now: { bench.clock.now }, sleep: { _ in }, begin: { file, expire in
            #expect(file.title == "file.bin")
            #expect(transfer.expire == nil)
            transfer.expire = expire
            return transfer
        }, updated: { await bench.heard.hear($0) })
        await uploads.add([item])
        await uploads.settled()
        await uploads.connectionReturned()
        await uploads.workspaceAwake()
        await uploads.settled()
        #expect(transfer.probes == 1)
        #expect(transfer.offsets == [0])
        #expect(transfer.finished == [false])
        #expect(await bench.heard.last("file")?.state == .waiting)

        await uploads.foreground()
        await uploads.settled()
        #expect(transfer.probes == 2)
        #expect(transfer.offsets == [0, mebibyte])
        #expect(transfer.received == item.size)
        #expect(await bench.heard.last("file")?.state == .uploaded(path: "file.bin", absolutePath: "/work/file.bin"))
    }

    @MainActor @Test func onlyNewLargeFilesAskForSystemTimeAndShowConfirmedBytes() async throws {
        let bench = Bench(), transfer = Transfer()
        let item = try await bench.item("file", bytes(mebibyte + 3))
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            bench.clock.advance()
            return try await transfer.answer(params)
        }, now: { bench.clock.now }, begin: { _, _ in transfer }, updated: { _ in })
        await uploads.add([item])
        await uploads.settled()
        #expect(transfer.reported == [0, mebibyte, item.size])
        #expect(transfer.finished == [true])

        let declined = Transfer()
        let ordinary = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            try await declined.answer(params)
        }, begin: { _, _ in nil }, updated: { _ in })
        await ordinary.add([item])
        await ordinary.settled()
        #expect(declined.received == item.size)

        let restored = Transfer()
        let drafts = AttachmentUploads(chat: bench.chat, files: bench.files, request: { _, params, _ in
            try await restored.answer(params)
        }, begin: { _, _ in Issue.record("Automatic recovery asked for system time"); return nil }, updated: { _ in })
        await drafts.add([item], fromDraft: true)
        await drafts.settled()
        #expect(restored.received == item.size)
    }

    @Test func filesGoTwoAtATimeInTheOrderTheyWereAdded() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let ids = ["a", "b", "c", "d", "e"]
        var items: [ComposerItem] = []
        for id in ids {
            items.append(try await bench.item(id, bytes(3_000)))
            await bench.workspace.hold(id, .piece(0))
        }
        await uploads.add(items)
        await bench.workspace.reached("a", .piece(0))
        await bench.workspace.reached("b", .piece(0))
        for _ in 0..<50 { await Task.yield() }
        #expect(await Set(bench.workspace.calls.map(\.id)) == ["a", "b"])
        #expect(await bench.heard.last("c")?.state == .waiting)
        // Whichever finishes first makes room for the next in line.
        await bench.workspace.release("b", .piece(0))
        await bench.workspace.reached("c", .piece(0))
        #expect(await Set(bench.workspace.calls.map(\.id)) == ["a", "b", "c"])
        for id in ["a", "c", "d", "e"] {
            await bench.workspace.reached(id, .piece(0))
            await bench.workspace.release(id, .piece(0))
        }
        await uploads.settled()
        #expect(await bench.workspace.most == 2)
        for id in ids {
            #expect(await bench.saved(id) == bytes(3_000))
            #expect(await bench.heard.last(id)?.state == bench.there(id))
        }
    }

    @Test func aFileGoesAPieceAtATimeAndTellsHowFarItIs() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let data = bytes(2 * mebibyte + 700)
        await uploads.add([try await bench.item("a", data)])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0), .piece(mebibyte), .piece(2 * mebibyte)])
        #expect(await bench.saved("a") == data)
        #expect(await bench.heard.states("a") == [
            .waiting, .uploading(sent: 0), .uploading(sent: mebibyte), .uploading(sent: 2 * mebibyte),
            .uploading(sent: data.count), bench.there("a"),
        ])
        #expect(bench.clock.pauses.isEmpty)
    }

    @Test func progressIsToldTenTimesASecondAndAtTheEnd() async throws {
        let bench = Bench(step: .milliseconds(30)), uploads = bench.uploads()
        let data = bytes(12 * mebibyte)
        await uploads.add([try await bench.item("a", data)])
        await uploads.settled()
        // After the first at 30 ms, one each 120 ms: the fourth, the eighth and the last piece.
        let told = await bench.heard.states("a").filter { if case .uploading = $0 { true } else { false } }
        #expect(told.first == .uploading(sent: 0) && told.last == .uploading(sent: data.count))
        #expect(told.count <= 4)
    }

    @Test func anEmptyFileIsThereAtOnce() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await uploads.add([try await bench.item("a", Data())])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start])
        #expect(await bench.saved("a") == Data())
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
    }

    @Test func itTriesThreeTimesAndThenWaitsForYou() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let trouble = AttachmentRequestError.refused(code: "WORKSPACE_ERROR",
                                                     message: "The workspace request could not be completed.")
        await bench.workspace.fail("a", .piece(0), .error(trouble), .error(trouble), .error(trouble))
        await uploads.add([try await bench.item("a", bytes(500)), try await bench.item("b", bytes(500))])
        await uploads.settled()
        #expect(await bench.heard.last("a")?.state == .failed)
        #expect(await bench.workspace.steps("a").filter { $0 == .piece(0) }.count == 3)
        #expect(bench.clock.pauses == [.seconds(1), .seconds(3)])
        #expect(await bench.workspace.unfinished.isEmpty)
        #expect(await bench.heard.last("b")?.state == bench.there("b"))

        let before = await bench.workspace.steps("a").count
        await uploads.retry("a")
        await uploads.settled()
        #expect(await bench.workspace.steps("a").dropFirst(before).first == .resolve)
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
        // Only one that failed can be tried again.
        let calls = await bench.workspace.calls.count
        await uploads.retry("a")
        await uploads.retry("nobody")
        await uploads.settled()
        #expect(await bench.workspace.calls.count == calls)
    }

    @Test func aLostAnswerCostsNoPieceTwice() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let data = bytes(6 * mebibyte)
        // Three in one file, but each got further than the one before, so it never gives up.
        for piece in [0, 2, 4] { await bench.workspace.fail("a", .piece(piece * mebibyte), .lost) }
        await uploads.add([try await bench.item("a", data)])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [
            .start, .piece(0), .resolve, .piece(mebibyte), .piece(2 * mebibyte), .resolve,
            .piece(3 * mebibyte), .piece(4 * mebibyte), .resolve, .piece(5 * mebibyte),
        ])
        #expect(await bench.saved("a") == data)
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
        #expect(bench.clock.pauses == [.seconds(1), .seconds(1), .seconds(1)])
    }

    @Test func aPieceThatNeverArrivedGoesAgainFromWhereTheWorkspaceStands() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let data = bytes(3 * mebibyte)
        await bench.workspace.fail("a", .piece(mebibyte), .error(.closed))
        await uploads.add([try await bench.item("a", data)])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [
            .start, .piece(0), .piece(mebibyte), .resolve, .piece(2 * mebibyte), .piece(mebibyte), .piece(2 * mebibyte),
        ])
        #expect(await bench.workspace.refusals.filter { $0.contains("offset") }.count == 1)
        #expect(await bench.saved("a") == data)
    }

    @Test func aFileWhoseLastAnswerWasLostIsNotSentAgain() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await bench.workspace.fail("a", .piece(0), .lost)
        await uploads.add([try await bench.item("a", bytes(900))])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0), .resolve])
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
    }

    @Test func cancellingInTheMiddleOfAPieceWaitsForItAndThenDropsTheFile() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await bench.workspace.hold("a", .piece(mebibyte))
        try await uploads.add([bench.item("a", bytes(3 * mebibyte))] + bench.items("b", "c"))
        await bench.workspace.reached("a", .piece(mebibyte))
        while await bench.heard.last("a")?.state != .uploading(sent: mebibyte) { await Task.yield() }
        let heard = await bench.heard.states("a").count
        await uploads.cancel("a")
        for _ in 0..<50 { await Task.yield() }
        #expect(await bench.workspace.steps("a").last == .piece(mebibyte))
        await bench.workspace.release("a", .piece(mebibyte))
        await uploads.settled()
        #expect(await bench.workspace.steps("a").suffix(2) == [.piece(mebibyte), .abort])
        #expect(await bench.workspace.refusals.isEmpty)
        #expect(await bench.workspace.unfinished.isEmpty)
        #expect(await bench.saved("a") == nil)
        #expect(await bench.heard.states("a").count == heard)
        #expect(await bench.heard.last("c")?.state == bench.there("c"))
    }

    @Test func cancellingWhileTheLastPieceIsOnItsWayTellsNothingMore() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let item = try await bench.item("a", bytes(900))
        await bench.workspace.hold("a", .piece(0))
        await uploads.add([item])
        await bench.workspace.reached("a", .piece(0))
        while await bench.heard.last("a")?.state != .uploading(sent: 0) { await Task.yield() }
        await uploads.cancel("a")
        await uploads.cancel("a")
        // Brought back before the workspace answered: it waits for that, then asks, because the file is there by then.
        await uploads.add([item])
        for _ in 0..<50 { await Task.yield() }
        #expect(await bench.workspace.steps("a") == [.start, .piece(0)])
        await bench.workspace.release("a", .piece(0))
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0), .resolve])
        #expect(await bench.workspace.refusals.isEmpty)
        #expect(await bench.heard.states("a") == [.waiting, .uploading(sent: 0), .waiting, bench.there("a")])
    }

    @Test func cancellingEndsAPauseBetweenTries() async throws {
        let bench = Bench()
        let uploads = AttachmentUploads(chat: bench.chat, files: bench.files, request: { op, params, _ in
            try await bench.workspace.answer(op, params)
        }, sleep: {
            bench.clock.pause($0)
            try await Task.sleep(for: .seconds(3600))
        }, updated: { _ in })
        await bench.workspace.fail("a", .piece(0), .error(.closed))
        await uploads.add([try await bench.item("a", bytes(900))])
        while bench.clock.pauses.isEmpty { await Task.yield() }
        await uploads.cancel("a")
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0), .abort])
        #expect(await bench.workspace.unfinished.isEmpty)
    }

    @Test func theSameItemAddedTwiceGoesOnce() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let item = try await bench.item("a", bytes(900))
        await uploads.add([item, item])
        await uploads.add([item])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0)])
        // One that is already there says so again.
        await uploads.add([item])
        await uploads.settled()
        #expect(await bench.workspace.steps("a") == [.start, .piece(0)])
        #expect(await bench.heard.states("a").suffix(2) == [bench.there("a"), bench.there("a")])
    }

    @Test func aWorkspaceThatFallsAsleepHoldsEverythingWithoutUsingUpATry() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let data = bytes(3 * mebibyte)
        await bench.workspace.hold("a", .piece(mebibyte))
        await bench.workspace.fail("a", .piece(mebibyte), .error(.asleep))
        try await uploads.add([bench.item("a", data)] + bench.items("b", "c"))
        await bench.workspace.reached("a", .piece(mebibyte))
        while await bench.heard.last("c")?.state != bench.there("c") { await Task.yield() }
        await bench.workspace.forgetUploads()
        await bench.workspace.leave(.asleep)
        await bench.workspace.release("a", .piece(mebibyte))
        await uploads.settled()
        #expect(await bench.heard.last("a") == AttachmentUpdate(id: "a", state: .waiting, waitsFor: .workspace))

        // What is added now waits for the same, and nothing is asked of a sleeping workspace.
        let calls = await bench.workspace.calls.count
        await uploads.add([try await bench.item("d", bytes(10))])
        await uploads.connectionReturned()
        await uploads.settled()
        #expect(await bench.heard.last("d") == AttachmentUpdate(id: "d", state: .waiting, waitsFor: .workspace))
        #expect(await bench.workspace.calls.count == calls)

        await bench.workspace.leave(nil)
        await uploads.workspaceAwake()
        await uploads.settled()
        #expect(bench.clock.pauses.isEmpty)
        #expect(await bench.saved("a") == data)
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
        #expect(await bench.heard.last("d")?.state == bench.there("d"))
    }

    @Test func withoutAConnectionEverythingWaitsUntilItReturns() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await bench.workspace.leave(.offline)
        await uploads.add(try await bench.items("a", "b", "c"))
        await uploads.settled()
        for id in ["a", "b", "c"] {
            #expect(await bench.heard.last(id) == AttachmentUpdate(id: id, state: .waiting, waitsFor: .connection))
        }
        #expect(await bench.workspace.steps("c").isEmpty)
        // Taking one away needs no connection.
        await uploads.cancel("b")
        await bench.workspace.leave(nil)
        await uploads.connectionReturned()
        await uploads.settled()
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
        #expect(await bench.heard.last("c")?.state == bench.there("c"))
        #expect(await bench.saved("b") == nil)
        #expect(bench.clock.pauses.isEmpty)
        #expect(await bench.workspace.unfinished.isEmpty)
    }

    @Test func aConnectionThatReturnedBeforeTheOldOnesErrorCameIsNotMissed() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await bench.workspace.hold("a", .piece(0))
        await bench.workspace.fail("a", .piece(0), .error(.offline))
        await uploads.add([try await bench.item("a", bytes(10))])
        await bench.workspace.reached("a", .piece(0))
        await uploads.connectionReturned()
        await bench.workspace.release("a", .piece(0))
        await uploads.settled()
        #expect(await bench.heard.last("a")?.state == bench.there("a"))
    }

    @Test func afterARelaunchTheWorkspaceIsAskedFirst() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let arrived = try await bench.item("arrived", bytes(900))
        let half = try await bench.item("half", bytes(mebibyte + 9))
        await bench.workspace.put(bytes(900), at: bench.workspace.path("arrived", "arrived.bin"))
        // What the launch before left there half done, under the item's own id.
        _ = try await bench.workspace.answer("attachment.write", [
            "attachmentId": .string("half"), "uploadId": .string("half"), "filename": .string("half.bin"),
            "mimeType": .string("application/octet-stream"), "offset": .integer(0), "base64": .string("AAAA"),
            "totalBytes": .integer(Int64(mebibyte + 9)),
        ])
        await uploads.add([arrived, half], fromDraft: true)
        await uploads.settled()
        #expect(await bench.workspace.steps("arrived") == [.resolve])
        #expect(await bench.heard.last("arrived")?.state == bench.there("arrived"))
        #expect(await bench.workspace.steps("half") == [.piece(0), .resolve, .abort, .start, .piece(0),
                                                        .piece(mebibyte)])
        #expect(await bench.saved("half") == bytes(mebibyte + 9))
    }

    @Test func anExistingFileOfADifferentSizeIsNeitherReplacedNorSent() async throws {
        let bench = Bench(), uploads = bench.uploads()
        await bench.workspace.put(bytes(3), at: bench.workspace.path("a", "a.bin"))
        await uploads.add([try await bench.item("a", bytes(900))])
        await uploads.settled()
        #expect(await bench.workspace.refusals.contains { $0.contains("already exists") })
        #expect(await bench.saved("a") == bytes(3))
        #expect(await bench.heard.last("a")?.state == .failed)
    }

    @Test func whatCanNeverGoSaysSoAtOnce() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let archive = try await bench.item("zip", bytes(10), name: "photos.zip")
        let uncopied = ComposerItem(id: "uncopied", kind: .file, name: "a", detail: "", mimeType: "text/plain", size: 1)
        let missing = ComposerItem(id: "missing", kind: .file, name: "a", detail: "", mimeType: "text/plain", size: 1,
                                   file: "missing")
        await uploads.add([archive, missing, uncopied])
        await uploads.settled()
        #expect(await bench.heard.last("zip")?.state == .notAllowed)
        #expect(await bench.heard.last("missing")?.state == .notFound)
        #expect(await bench.heard.last("uncopied")?.state == .notFound)
        #expect(await Set(bench.workspace.calls.map(\.id)) == ["zip"])
        #expect(bench.clock.pauses.isEmpty)
        #expect(await bench.workspace.unfinished.isEmpty)
    }

    @Test func aFileOverTheLimitNeverLeavesThisIPhone() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let said = ComposerItem(id: "said", kind: .video, name: "a.mov", detail: "", mimeType: "video/quicktime",
                                size: AttachmentPolicy.maxBytes + 1)
        // A file with a hole for its content takes no room.
        let grown = try await bench.item("grown", Data())
        let handle = try FileHandle(forWritingTo: try #require(bench.files.url("grown", in: bench.chat)))
        try handle.truncate(atOffset: UInt64(AttachmentPolicy.maxBytes) + 1)
        try handle.close()
        await uploads.add([said, grown])
        await uploads.settled()
        #expect(await bench.heard.last("said")?.state == .tooLarge)
        #expect(await bench.heard.last("grown")?.state == .tooLarge)
        #expect(await bench.workspace.calls.isEmpty)
        // The workspace says the same in its own words.
        let refusal = AttachmentRequestError.refused(code: "ATTACHMENT_INVALID",
                                                     message: "File exceeds the 500 MB attachment limit")
        await bench.workspace.fail("b", .start, .error(refusal))
        await uploads.add([try await bench.item("b", bytes(10))])
        await uploads.settled()
        #expect(await bench.heard.last("b")?.state == .tooLarge)
    }

    @Test func nothingStaysBehindOnceItIsDone() async throws {
        let bench = Bench()
        weak var gone: AttachmentUploads?
        do {
            let uploads = bench.uploads()
            gone = uploads
            await bench.workspace.fail("b", .start, .error(.closed), .error(.closed), .error(.closed))
            try await uploads.add([bench.item("a", bytes(2 * mebibyte))] + bench.items("b", "c"))
            await uploads.cancel("c")
            await uploads.settled()
        }
        // The last task lets go of it as it ends.
        while gone != nil { await Task.yield() }
        do {
            let uploads = bench.uploads()
            gone = uploads
            await bench.workspace.leave(.asleep)
            await uploads.add([try await bench.item("d", bytes(10))])
            await uploads.settled()
        }
        while gone != nil { await Task.yield() }
    }

    @Test func comingAndGoingInAnyOrderLeavesEverythingStraight() async throws {
        let bench = Bench(), uploads = bench.uploads()
        let count = 60
        for index in 0..<count {
            let id = "f\(index)"
            if index % 5 == 1 { await bench.workspace.fail(id, .piece(0), .lost) }
            if index % 7 == 2 { await bench.workspace.fail(id, .start, .error(.closed)) }
            if index % 11 == 3 { await bench.workspace.fail(id, .piece(0), .error(.offline)) }
        }
        try await withThrowingTaskGroup(of: Void.self) { group in
            for index in 0..<count {
                group.addTask {
                    let id = "f\(index)"
                    let item = try await bench.item(id, bytes(100 + index))
                    await uploads.add([item])
                    if index % 3 == 0 {
                        for _ in 0..<index { await Task.yield() }
                        await uploads.cancel(id)
                        if index % 2 == 0 { await uploads.add([item]) }
                    }
                }
                group.addTask { await uploads.connectionReturned() }
            }
            try await group.waitForAll()
        }
        // Each lost connection holds everything again until the next one is up.
        for _ in 0..<count {
            await uploads.connectionReturned()
            await uploads.settled()
        }
        #expect(await bench.workspace.most <= 2)
        #expect(await bench.workspace.unfinished.isEmpty)
        #expect(await !bench.workspace.refusals.contains { refusal in
            ["busy", "Too many", "let go"].contains { refusal.contains($0) }
        })
        for index in 0..<count where index % 3 != 0 || index % 2 == 0 {
            let id = "f\(index)"
            #expect(await bench.heard.last(id)?.state == bench.there(id), "\(id)")
            #expect(await bench.saved(id) == bytes(100 + index))
        }
    }
}
