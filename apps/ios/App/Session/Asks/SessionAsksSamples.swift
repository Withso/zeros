#if DEBUG
import Foundation
import ZerosCore

/// The cards above the message field on the real screen: `-session-sample asks-45` opens Session 45 of the board and
/// `asks-composer-84` Composer 84. They are the cases of `-asks-lab`, as far as a sample can hold them; the lab keeps the
/// ones that need a server which answers late, breaks off or tells of someone else.
extension SessionSample {
    nonisolated static func asks(_ name: String) -> SessionSample? {
        guard name.hasPrefix("asks-") else { return nil }
        return SessionAsksSample.named(String(name.dropFirst(5))).flatMap { SessionSample($0) }
    }

    private nonisolated init?(_ frame: SessionAsksSample) {
        guard !frame.isFull, !frame.isClosed, !frame.isSettingUp, !frame.hasPicture,
              frame.asks.allSatisfy({ if case .taken = $0.fate { true } else { false } }),
              let messages = Self.messages(of: frame) else { return nil }
        self.init(messages: messages, live: frame.live ?? .idle, draft: frame.words)
        title = frame.lines.isEmpty ? "New session" : title
        chat = ["permissionMode": .string(frame.mode)]
        if frame.agent.isEmpty { chat.merge(["agentId": nil, "agentName": nil, "model": nil]) { $1 } }
        workspace["state"] = .string(frame.workspace.rawValue)
        // The frames have no pull request.
        workspace["github"] = .null
        if !frame.isYours { workspace.merge(["creatorUserId": "99999999-9999-4999-8999-999999999999", "canExecute": true]) { $1 } }
        if frame.lostWork { workspace["lostWork"] = ["restored": "backup", "stoppedAt": "2026-12-24T10:00:00.000Z"] }
        if !frame.asks.isEmpty {
            frames = [["type": "AGENT_SESSION_LOADED", "executionId": "run"]] + frame.asks.compactMap { ask in
                var fields = (try? JSONDecoder().decode(CloudJSONValue.self, from: Data(ask.frame.utf8)))?.objectValue
                fields?["chatId"] = .string(Self.chatID)
                return fields
            }
        }
        queued = frame.queue.messages
        switch frame.queue.first {
        case .waits: break
        case .refused(let reason): sends = [.refused(reason)]
        case .unanswered, .ended: return nil
        }
        switch frame.start {
        // The test goes there by itself: to the second question, and to Stop.
        case .nothing, .page, .stop: break
        case .send(let words): queued.append(words)
        case .allow, .edit: return nil
        }
        // As often as the phone may ask while the screen stands there.
        switch frame.posts {
        case .taken: break
        case .unreachable: (sends, online) = (Array(repeating: .neverLeft, count: 100), false)
        case .updating: sends = Array(repeating: .maintenance, count: 100)
        }
        switch frame.stops {
        case .taken: break
        case .underWay: slow = [.stop]
        case .unanswered: failing = [.stop]
        case .finished, .newer: return nil
        }
    }

    /// The chat of the frame with real steps. Nil for lines that the chat's own samples have.
    private nonisolated static func messages(of frame: SessionAsksSample) -> [Message]? {
        let newest = frame.lines.lastIndex { if case .yours = $0 { true } else { false } }
        var messages: [Message] = []
        for (index, line) in frame.lines.enumerated() {
            switch line {
            case .yours(let text) where index == newest && !frame.summary.isEmpty:
                let summary = try? JSONDecoder().decode(CloudJSONValue.self, from: Data(frame.summary.utf8))
                messages.append(.user(text, id: SessionAsksSample.turn, ["turnSummary": summary ?? nil]))
            case .yours(let text): messages.append(.user(text, id: index == newest ? SessionAsksSample.turn : nil))
            case .theirs(let text): messages.append(.user(text))
            case .agent(let text): messages.append(.agent(text))
            case .step(let words): messages += steps(words)
            case .working: break
            case .plan, .answered, .stopped: return nil
            }
        }
        messages += frame.rows.map { Message(id: "", kind: $0.kind, payload: $0.payload, createdAt: time(ago: $0.age)) }
        let rows = frame.rows.count
        return messages.enumerated().map { index, message in
            // The example account offers Opus 5.5.
            Message(id: message.id, kind: message.kind,
                    payload: message.payload.replacingOccurrences(of: "claude-opus-5-6", with: "claude-opus-5-5"),
                    createdAt: index < messages.count - rows ? time(ago: Double(messages.count - index) * 20) : message.createdAt)
        }
    }

    /// "Edited 2 files, ran 1 command" as the three calls it stands for.
    private nonisolated static func steps(_ line: String) -> [Message] {
        let files = ["ActivityLead", "PuzzleGlyph", "RunStream", "Shimmer", "WorkspaceRow", "ChatTitle", "FirstLoad", "Search", "Home"]
        return line.components(separatedBy: ", ").flatMap { part -> [Message] in
            let words = part.split(separator: " ")
            guard words.count == 3, let count = Int(words[1]) else { return [] }
            return (0..<count).map { index in
                let path = "App/Design/\(files[index % files.count]).swift"
                return switch words[0].lowercased() {
                case "ran": .tool("Bash", kind: "execute", input: ["command": "pnpm test:ios"], output: "Test run passed")
                case "edited":
                    .tool("Edit", kind: "edit", input: ["file_path": .string(path), "old_string": "style: .agent",
                                                        "new_string": "style: .stream"])
                default: .tool("Read", kind: "read", input: ["file_path": .string(path)], output: "import SwiftUI")
                }
            }
        }
    }
}

/// What the cards' buttons ask the server for.
extension SessionSampleTransport {
    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await detail(key) }
    func recoverWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await detail(key) }
    func dismissLostWork(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse { try await detail(key) }
    func toolSignIn(_ owner: OrganizationKey, server: String) async throws -> URL {
        guard let page = URL(string: "https://example.invalid/sign-in") else { throw ShellError.missingFixture }
        return page
    }
}
#endif
