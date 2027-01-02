import Foundation
import Network
import Testing
@testable import Zeros

/// A measurement, not a check: how long a socket stays open once the other end says nothing more.
@Suite(.timeLimit(.minutes(5)))
struct SilentLineTests {
    static let most: Double = 150

    @Test func neverAPing() async throws { try await measure("never a ping", pings: 0, answersPings: true, asks: false) }
    @Test func pingsForAWhile() async throws { try await measure("pings every 10 s, 7 times", pings: 7, answersPings: true, asks: false) }
    @Test func aPingIsNotAnswered() async throws { try await measure("the phone's own ping at 5 s", pings: 0, answersPings: false, asks: true) }

    private func measure(_ name: String, pings: Int, answersPings: Bool, asks: Bool) async throws {
        let server = try SilentServer(answersPings: answersPings), port = try await server.start()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)/"))
        let bridge = WebSocketBridge(url: url, protocols: ["silent"])
        let hello = try await bridge.receive(), clock = ContinuousClock(), start = clock.now
        let pinging = Task {
            for _ in 0..<pings {
                try await Task.sleep(for: .seconds(10))
                server.ping()
            }
        }
        let asking = Task { () -> String in
            guard asks else { return "not asked" }
            let task = URLSession.shared.webSocketTask(with: WebSocketBridge.request(url: url, protocols: ["silent"]))
            task.resume()
            _ = try await task.receive()
            try await Task.sleep(for: .seconds(5))
            let asked = clock.now
            let result = await withCheckedContinuation { done in
                let once = Once(done)
                task.sendPing { once.finish($0.map { "error \(($0 as NSError).code)" } ?? "answered") }
                Task { try? await Task.sleep(for: .seconds(Self.most - 20)); once.finish("no word") }
            }
            return "\(result) after \(asked.duration(to: clock.now))"
        }
        let end = Task { () -> String in
            do { while true { _ = try await bridge.receive() } } catch { return "error \((error as NSError).code)" }
        }
        let limit = Task { try await Task.sleep(for: .seconds(Self.most)); bridge.close() }
        let how = await end.value, lasted = start.duration(to: clock.now)
        limit.cancel()
        let ping = (try? await asking.value) ?? "failed"
        pinging.cancel()
        server.stop()
        Issue.record("MEASURED \(name): \(hello.count) bytes of hello, the socket ended with \(how) after \(lasted); its own ping: \(ping)")
    }
}

private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done: CheckedContinuation<String, Never>?
    init(_ done: CheckedContinuation<String, Never>) { self.done = done }
    func finish(_ value: String) { lock.withLock { done?.resume(returning: value); done = nil } }
}

private final class SilentServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "silent")
    private var lines: [NWConnection] = []

    init(answersPings: Bool) throws {
        let socket = NWProtocolWebSocket.Options()
        socket.autoReplyPing = answersPings
        socket.setClientRequestHandler(queue) { offered, _ in .init(status: .accept, subprotocol: offered.first) }
        let parameters = NWParameters.tcp
        parameters.defaultProtocolStack.applicationProtocols.insert(socket, at: 0)
        listener = try NWListener(using: parameters, on: .any)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] line in
            lines.append(line)
            line.stateUpdateHandler = { [self] in if case .ready = $0 { say(.text, "hello", to: line) } }
            line.start(queue: queue)
            hear(line)
        }
        return try await withCheckedThrowingContinuation { ready in
            listener.stateUpdateHandler = { [self] in
                switch $0 {
                case .ready:
                    listener.stateUpdateHandler = nil
                    ready.resume(returning: listener.port?.rawValue ?? 0)
                case .failed(let error):
                    listener.stateUpdateHandler = nil
                    ready.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func ping() { queue.async { [self] in for line in lines { say(.ping, "", to: line) } } }
    func stop() { queue.async { [self] in listener.cancel(); for line in lines { line.cancel() } } }

    private func hear(_ line: NWConnection) {
        line.receiveMessage { [self] _, _, _, error in if error == nil { hear(line) } }
    }

    private func say(_ opcode: NWProtocolWebSocket.Opcode, _ text: String, to line: NWConnection) {
        let context = NWConnection.ContentContext(identifier: "say", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
        line.send(content: Data(text.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}
