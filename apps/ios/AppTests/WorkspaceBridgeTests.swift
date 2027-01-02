import Foundation
import Testing
import ZerosCore
@testable import Zeros

@Suite(.timeLimit(.minutes(1)))
struct WorkspaceBridgeTests {
    @Test func answersReachTheirRequestsInAnyOrder() async throws {
        let line = TestLine(), bridge = WorkspaceBridge { try await line.open() }
        let file = Task { try await bridge.request("file.read", ["path": "a"], timeout: .seconds(30)) }
        let first = try await line.asked()
        let tree = Task { try await bridge.request("file.tree", [:], timeout: .seconds(30)) }
        let second = try await line.asked()
        line.answer(second, "the tree")
        line.answer(first, "the file")
        #expect(try await tree.value == "the tree")
        #expect(try await file.value == "the file")
        #expect(line.opened == 1)
        // Who we are comes before the first request.
        #expect(line.sent.map { $0["type"] } == ["CONNECTED", "WORKSPACE_REQUEST", "WORKSPACE_REQUEST"])
        await bridge.close()
    }

    @Test func aGuardedResetNeedsTheWindowOnThisConnection() async throws {
        let line = TestLine(), bridge = WorkspaceBridge { try await line.open() }
        let window = Task { try await bridge.request("messages.window", ["chatId": "a"], timeout: .seconds(5)) }
        line.answer(try await line.asked(), ["cutRevision": true])
        _ = try await window.value
        line.breakOff()
        await line.closed(0)
        let read = Task { try await bridge.request("messages.window", ["chatId": "a"], timeout: .seconds(5)) }
        line.answer(try await line.asked(), ["messages": []])
        _ = try await read.value
        await #expect(throws: WorkspaceRequestFailure.unavailable) {
            try await bridge.request("turns.reset", ["chatId": "a", "expectedHistory": ["revision": 7, "lastMsgId": "tail"]],
                                     timeout: .seconds(2))
        }
        #expect(!line.sent.contains { $0["op"] == "turns.reset" })
        await bridge.close()
    }

    @Test func aSleepingWorkspaceIsItsOwnError() async {
        let line = TestLine()
        line.refuses = CloudRefusal(status: 409, code: "cloud_workspace_not_running")
        let bridge = WorkspaceBridge { try await line.open() }
        await #expect(throws: WorkspaceRequestFailure.asleep) { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        #expect(line.opened == 0)
    }

    @Test func aRefusalKeepsItsCode() async throws {
        let line = TestLine()
        line.refuses = CloudRefusal(status: 403, code: "cloud_workspace_access_denied")
        let bridge = WorkspaceBridge { try await line.open() }
        await #expect(throws: WorkspaceRequestFailure.refused(code: "cloud_workspace_access_denied", message: "")) {
            try await bridge.request("file.read", [:], timeout: .seconds(30))
        }
        line.refuses = nil
        let push = Task { try await bridge.request("git.push", [:], timeout: .seconds(30)) }
        let id = try await line.asked()
        line.say(["type": "WORKSPACE_ERROR", "requestId": .string(id), "op": "git.push", "code": "NOT_FOUND", "message": "No branch"])
        await #expect(throws: WorkspaceRequestFailure.refused(code: "NOT_FOUND", message: "No branch")) { try await push.value }
        await bridge.close()
    }

    @Test func aLookIsAskedAgainAfterABreakAndAChangeIsNot() async throws {
        let line = TestLine(), bridge = WorkspaceBridge(pause: { if $0 > .seconds(5) { try await Task.sleep(for: $0) } }) { try await line.open() }
        let look = Task { try await bridge.request("git.status", [:], timeout: .seconds(30)) }
        _ = try await line.asked()
        let change = Task { try await bridge.request("git.push", [:], timeout: .seconds(30)) }
        _ = try await line.asked()
        line.breakOff()
        await #expect(throws: WorkspaceRequestFailure.noAnswer(mayHaveRun: true)) { try await change.value }
        let again = try await line.asked()
        line.answer(again, "clean")
        #expect(try await look.value == "clean")
        #expect(line.opened == 2)
        await bridge.close()
    }

    @Test func timeRunsOutWithAWordOnWhetherItMayHaveRun() async throws {
        let line = TestLine(), clock = TestPause(), bridge = WorkspaceBridge(pause: clock.wait) { try await line.open() }
        let slow = Task { try await bridge.request("git.push", [:], timeout: .seconds(9)) }
        _ = try await line.asked()
        await clock.end(.seconds(9))
        await #expect(throws: WorkspaceRequestFailure.noAnswer(mayHaveRun: true)) { try await slow.value }

        line.refuses = URLError(.notConnectedToInternet)
        let offline = WorkspaceBridge(pause: clock.wait) { try await line.open() }
        let never = Task { try await offline.request("git.push", [:], timeout: .seconds(8)) }
        await clock.end(.seconds(8))
        await #expect(throws: WorkspaceRequestFailure.noAnswer(mayHaveRun: false)) { try await never.value }
        await bridge.close()
        await offline.close()
    }

    @Test func anUnusedConnectionClosesAndTheNextRequestOpensAnother() async throws {
        let line = TestLine(), clock = TestPause()
        let bridge = WorkspaceBridge(idle: .seconds(30), pause: clock.wait) { try await line.open() }
        let first = Task { try await bridge.request("file.read", [:], timeout: .seconds(9)) }
        line.answer(try await line.asked(), 1)
        #expect(try await first.value == 1)
        await clock.end(.seconds(30))
        await line.closed(0)
        let second = Task { try await bridge.request("file.read", [:], timeout: .seconds(9)) }
        line.answer(try await line.asked(), 2)
        #expect(try await second.value == 2)
        #expect(line.opened == 2)
        await bridge.close()
    }

    @Test func aListenerHearsTheNewsAndEveryNewConnection() async throws {
        let line = TestLine(), bridge = WorkspaceBridge(pause: { if $0 > .seconds(5) { try await Task.sleep(for: $0) } }) { try await line.open() }
        var news = await bridge.news().makeAsyncIterator()
        #expect(await news.next() == .connected)
        line.say(["type": "DB_CHANGED", "kinds": ["messages"], "chatIds": ["one"]])
        #expect(await news.next() == .changed(kinds: ["messages"], chatIDs: ["one"]))
        line.breakOff()
        #expect(await news.next() == .disconnected(asleep: false))
        #expect(await news.next() == .connected)
        await bridge.close()
        #expect(await news.next() == nil)
    }

    /// A start that failed can be tried again, also from the Mac: whoever listens hears of it, and a request is told.
    @Test func aListenerOutlivesAFailedStart() async throws {
        let line = TestLine(), clock = TestPause()
        line.refuses = CloudRefusal(status: 409, code: "workspace_unavailable")
        let bridge = WorkspaceBridge(pause: clock.wait) { try await line.open() }
        var news = await bridge.news().makeAsyncIterator()
        #expect(await news.next() == .disconnected(asleep: true))
        line.refuses = nil
        await clock.end(.seconds(1))
        #expect(await news.next() == .connected)
        await bridge.close()
    }

    /// Rights that change at the moment of connecting refuse that one try. A request waits for the next one.
    @Test(arguments: ["actor_changed", "actor_busy"]) func aRefusalForTheMomentIsAskedAgain(_ code: String) async throws {
        let line = TestLine(), clock = TestPause()
        line.refuses = CloudRefusal(status: 409, code: code)
        let bridge = WorkspaceBridge(pause: clock.wait) { try await line.open() }
        var news = await bridge.news().makeAsyncIterator()
        let file = Task { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        #expect(await news.next() == .disconnected(asleep: false))
        line.refuses = nil
        await clock.end(.seconds(1))
        #expect(await news.next() == .connected)
        line.answer(try await line.asked(), "late but there")
        _ = try await file.value
        await bridge.close()
    }

    @Test func losingAccessEndsEverything() async throws {
        let line = TestLine(), bridge = WorkspaceBridge { try await line.open() }
        let file = Task { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        _ = try await line.asked()
        await bridge.close()
        await #expect(throws: WorkspaceRequestFailure.unavailable) { try await file.value }
        await line.closed(0)
        await #expect(throws: WorkspaceRequestFailure.unavailable) { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        #expect(line.opened == 1)
    }

    @Test func aCancelledRequestStopsWaiting() async throws {
        let line = TestLine(), bridge = WorkspaceBridge { try await line.open() }
        let file = Task { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        let id = try await line.asked()
        file.cancel()
        await #expect(throws: CancellationError.self) { try await file.value }
        // The answer comes too late for anyone, and the connection goes on.
        line.answer(id, "late")
        let next = Task { try await bridge.request("file.read", [:], timeout: .seconds(30)) }
        line.answer(try await line.asked(), "next")
        #expect(try await next.value == "next")
        await bridge.close()
    }
}

/// The workspace's end of the connection: it says hello by itself, notes what arrives and says what the test tells it.
private nonisolated final class TestLine: @unchecked Sendable {
    private final class Socket: BridgeSocket, @unchecked Sendable {
        let line: TestLine, feed: AsyncThrowingStream<Data, any Error>.Continuation
        private var incoming: AsyncThrowingStream<Data, any Error>.Iterator
        let ending: AsyncStream<Void>.Continuation
        let ended: AsyncStream<Void>

        init(_ line: TestLine) {
            self.line = line
            let (stream, feed) = AsyncThrowingStream<Data, any Error>.makeStream()
            self.feed = feed
            incoming = stream.makeAsyncIterator()
            (ended, ending) = AsyncStream<Void>.makeStream()
        }

        func send(_ text: String) async throws { line.arrived(text) }
        func receive() async throws -> Data {
            guard let data = try await incoming.next() else { throw URLError(.networkConnectionLost) }
            return data
        }
        func close() {
            feed.finish()
            ending.finish()
        }
    }

    private let lock = NSLock()
    private var sockets: [Socket] = []
    private var frames: [[String: CloudJSONValue]] = []
    private let requests: AsyncStream<String>.Continuation
    private var asking: AsyncStream<String>.Iterator
    private var refusal: (any Error)?

    init() {
        let (stream, requests) = AsyncStream<String>.makeStream()
        self.requests = requests
        asking = stream.makeAsyncIterator()
    }

    var refuses: (any Error)? {
        get { lock.withLock { refusal } }
        set { lock.withLock { refusal = newValue } }
    }
    var opened: Int { lock.withLock { sockets.count } }
    var sent: [[String: CloudJSONValue]] { lock.withLock { frames } }

    func open() async throws -> any BridgeSocket {
        if let refuses { throw refuses }
        let socket = Socket(self)
        lock.withLock { sockets.append(socket) }
        socket.feed.yield(Data(#"{"type":"ENGINE_READY","capabilities":[]}"#.utf8))
        return socket
    }

    private func arrived(_ text: String) {
        guard case .object(let frame) = try? JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8)) else { return }
        lock.withLock { frames.append(frame) }
        if frame["type"] == "WORKSPACE_REQUEST", case .string(let id)? = frame["id"] { requests.yield(id) }
    }

    /// The id of the next request that arrives.
    func asked() async throws -> String {
        guard let id = await asking.next() else { throw CancellationError() }
        return id
    }

    func say(_ frame: [String: CloudJSONValue]) {
        guard let data = try? JSONEncoder().encode(CloudJSONValue.object(frame)) else { return }
        _ = lock.withLock { sockets.last }?.feed.yield(data)
    }

    func answer(_ id: String, _ result: CloudJSONValue) {
        say(["type": "WORKSPACE_RESPONSE", "requestId": .string(id), "op": "any", "result": result])
    }

    func breakOff() { lock.withLock { sockets.last }?.feed.finish(throwing: URLError(.networkConnectionLost)) }

    func closed(_ index: Int) async {
        guard let socket = lock.withLock({ sockets.indices.contains(index) ? sockets[index] : nil }) else { return }
        for await _ in socket.ended {}
    }
}

/// Waits that end when the test says so.
private actor TestPause {
    private var waits: [(time: Duration, end: CheckedContinuation<Void, Never>)] = []
    private var starting: [(time: Duration, begun: CheckedContinuation<Void, Never>)] = []

    @Sendable nonisolated func wait(_ time: Duration) async throws {
        await hold(time)
        try Task.checkCancellation()
    }

    private func hold(_ time: Duration) async {
        await withCheckedContinuation { wait in
            waits.append((time, wait))
            for start in starting where start.time == time { start.begun.resume() }
            starting.removeAll { $0.time == time }
        }
    }

    /// Ends the waits of this length, once there is one.
    func end(_ time: Duration) async {
        if !waits.contains(where: { $0.time == time }) {
            await withCheckedContinuation { starting.append((time, $0)) }
        }
        for wait in waits where wait.time == time { wait.end.resume() }
        waits.removeAll { $0.time == time }
    }
}
