import Foundation
import ZerosCore

/// One request to a workspace on a connection of its own, for what nothing else keeps open: it opens, asks, and closes
/// with the answer. It never wakes the workspace.
enum WorkspaceOneShot {
    nonisolated struct Refused: Error, Equatable { let code: String }

    static func ask(_ op: String, _ params: [String: CloudJSONValue], of key: ChatCacheKey.Workspace, over transport: any ShellTransport,
                    patience: Duration = .seconds(20), uuid: () -> UUID) async throws -> CloudJSONValue {
        let socket: any BridgeSocket
        do { socket = try await transport.openBridge(key) }
        catch let refusal as CloudRefusal where refusal.code == LiveAskConnection.notRunning { throw WorkspaceAsleep() }
        let id = uuid().uuidString.lowercased()
        let frame: [String: CloudJSONValue] = ["type": "WORKSPACE_REQUEST", "id": .string(id), "source": "browser",
                                               "timestamp": .integer(Int64(Date().timeIntervalSince1970 * 1000)),
                                               "op": .string(op), "params": .object(params)]
        let text = String(decoding: try JSONEncoder().encode(CloudJSONValue.object(frame)), as: UTF8.self)
        // A socket's receive ends only when it closes.
        let deadline = Task {
            try await Task.sleep(for: patience)
            socket.close()
        }
        defer {
            deadline.cancel()
            socket.close()
        }
        return try await withTaskCancellationHandler {
            while true {
                guard case .object(let answer)? = try? JSONDecoder().decode(CloudJSONValue.self, from: try await socket.receive()) else { continue }
                switch answer["type"] {
                case "ENGINE_READY":
                    try await socket.send(BridgeClientFrame.connected.encoded(id: uuid().uuidString.lowercased(), at: Date()))
                    try await socket.send(text)
                case "CONNECTION_REJECTED": throw BridgeRefused()
                case "WORKSPACE_RESPONSE" where answer["requestId"] == .string(id): return answer["result"] ?? .null
                case "WORKSPACE_ERROR" where answer["requestId"] == .string(id):
                    guard case .string(let code)? = answer["code"] else { throw Refused(code: "unknown") }
                    throw Refused(code: code)
                default: continue
                }
            }
        } onCancel: { socket.close() }
    }
}
