#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    static let listExample = ProcessInfo.processInfo.environment["CHAT_LIST_EXAMPLE"]
    static var holdsList: Bool { ["opening", "failure", "viewer", "paste", "move-failure"].contains(listExample ?? "") }

    /// A previous visit saved this draft but the phone has no saved chat list.
    func seedListDraft(in workspace: ChatCacheKey.Workspace) async throws {
        let key = ChatCacheKey(workspace: workspace, chatID: "chat-1")
        let files = GRDBChatCache().attachments
        if try await files.draft(key) == nil {
            try await files.save(ComposerDraft(text: ComposerText("Already here"), changedAt: .now), for: key)
        }
    }

    func listWorkspace(_ row: inout [String: Any]) {
        guard let example = listScenario else { return }
        row["github"] = nil
        row["chatEdits"] = 1
        if ["mine", "held", "offline-list"].contains(example) {
            row["viewerRole"] = "creator"
            row["teamWriting"] = 1
            row["canExecute"] = true
        }
        if example == "viewer" {
            row["readOnly"] = true
            row["canExecute"] = false
        }
        if example == "repositories" {
            let done = ["state": "succeeded", "startedAt": 100] as [String: Any]
            row["setup"] = done
            row["repositories"] = [("example/project", done), ("example/second", ["state": "failed", "startedAt": 200])].map {
                ["repository": $0.0, "checkoutPath": $0.0, "branch": "work", "baseBranch": "main", "setup": $0.1]
            }
        }
        if example == "retry-stopped" {
            row["setup"] = ["state": "interrupted", "startedAt": 1_800_000_002_000]
        }
        if example == "setup" || example == "retry-stop" {
            row["setup"] = ["state": "failed", "startedAt": 1_800_000_000_000, "finishedAt": 1_800_000_001_000, "exitCode": 1]
        }
    }

    func listChats(_ chats: inout [[String: Any]]) {
        guard let example = listScenario else { return }
        let count = ["mine", "held"].contains(example) ? 205 : 2
        chats = [["id": "chat-1", "title": "Planning session", "updatedAt": 1700000000000,
                  "agentId": "claude", "model": "claude-opus-5-5",
                  "historyCache": ["messageCount": count, "revision": 1]],
                 ["id": "chat-3", "title": "Empty session"]]
    }

    func listRow(_ index: Int) throws -> [String: Any]? {
        guard let example = listScenario else { return nil }
        var fields: [String: Any]
        if ["mine", "held"].contains(example) {
            fields = ["role": "user", "text": Self.message(index)]
            if index == 201 { fields["display"] = "quiet" }
            if index == 202 { fields["retracted"] = true }
        } else if example == "file", index == 0 {
            fields = ["role": "user", "text": "Read the note", "attachments": [
                ["name": "notes.md", "kind": "file", "mimeType": "text/markdown", "diskPath": "notes.md", "attachmentId": "notes"]]]
        } else { return nil }
        let data = try JSONSerialization.data(withJSONObject: fields)
        return ["index": index, "msgId": "note-\(index)", "kind": "text", "createdAt": 1700000000000 + index,
                "payload": String(decoding: data, as: UTF8.self)]
    }

    private static func message(_ index: Int) -> String {
        switch index {
        case 0: "My first note"
        case 200: "Another writer"
        case 201: "Quiet context"
        case 202: "Retracted context"
        case 203:
            "My latest note asks which screens still need a copy review. Check the labels for each action, " +
                "the messages that appear when the connection is slow, and the hints for anyone reading with VoiceOver " +
                "before the next release"
        case 204: "Unknown writer"
        default: "Other note \(index)"
        }
    }

    func sentMessages(_ key: ChatCacheKey) async throws -> [CloudSentMessage] {
        if listScenario == "held" { throw URLError(.notConnectedToInternet) }
        guard listScenario == "mine" else { throw ShellError.missingFixture }
        let prompts: [[String: Any]] = (0..<205).map {
            ["msgId": "note-\($0)", "text": String(Self.message($0).prefix(200)), "createdAt": 1700000000000 + $0]
        }
        let data = try JSONSerialization.data(withJSONObject: ["prompts": prompts])
        return try JSONDecoder().decode(CloudSentMessages.self, from: data).prompts
    }

    static let teammate = "11111111-aaaa-4111-8111-111111111111"

    func listSenders(_ messages: [String]) throws -> [String: String] {
        guard messages.count <= 200 else { throw ShellError.missingFixture }
        var result: [String: String] = [:]
        for id in messages where id != "note-204" {
            result[id] = ["note-0", "note-201", "note-202", "note-203"].contains(id) ? Self.account.accountID : Self.teammate
        }
        return result
    }

    func memberNames(_ owner: OrganizationKey) async throws -> [String: String] {
        guard ["mine", "held"].contains(listScenario ?? "") else { throw ShellError.missingFixture }
        return [Self.account.accountID: "Alex", Self.teammate: "Alex"]
    }

    func useListExample(_ example: String) { listScenario = example }

    func editListTitle(_ key: ChatCacheKey, _ edit: CloudChatEdit) throws -> CloudChatEditReply.Chat {
        guard let listScenario else { throw ShellError.missingFixture }
        let name: String
        switch edit {
        case .suggestTitle(let suggestion):
            if listScenario.hasPrefix("legacy") {
                if listScenario == "legacy-renamed" { self.listScenario = "named" }
                throw CloudRefusal(status: 400, code: "invalid_request")
            }
            if listScenario == "lost-title" { throw URLError(.timedOut) }
            if listScenario == "concurrent" {
                let data = Data(#"{"chat":{"id":"\#(key.chatID)","title":"Already chosen","archived":false},"applied":false}"#.utf8)
                return try JSONDecoder().decode(CloudChatEditReply.self, from: data).chat
            }
            name = suggestion
        case .rename(let chosen): name = chosen
        case .closed: throw ShellError.missingFixture
        }
        listNames[key.chatID] = name
        return try JSONDecoder().decode(CloudChatEditReply.Chat.self, from: JSONEncoder().encode(["id": key.chatID, "title": name]))
    }
}

extension FixtureBridge {
    static func listAnswer(_ frame: [String: Any], _ answered: Answered, _ features: Set<String>) -> [String: Any]? {
        guard let op = frame["op"] as? String, let id = frame["id"] as? String,
              let params = frame["params"] as? [String: Any] else { return nil }
        if op == "workspace.rerunSetup", !features.contains("setup-rerun-v1") {
            return ["type": "WORKSPACE_ERROR", "requestId": id, "op": op, "code": "CLOUD_V2_UNSUPPORTED", "message": "Unsupported"]
        }
        let result: [String: Any]
        switch (FixtureTransport.listExample, op) {
        case ("repositories", "workspace.rerunSetup"):
            guard params["repository"] as? String == "example/second", params["expectedStartedAt"] as? Int == 200 else { return nil }
            answered.insert("second")
            result = ["startedAt": 300]
        case ("repositories", "workspace.setupInfo"):
            guard params["repository"] as? String == "example/second" else { return nil }
            result = ["hasCommand": true, "state": "failed", "truncated": false,
                      "log": answered.contains("second") ? "Tried second repository" : "Failed second repository"]
        case ("setup", "workspace.rerunSetup"), ("retry-stop", "workspace.rerunSetup"):
            guard params["repository"] as? String == "example/project", params["expectedStartedAt"] as? Int == 1_800_000_000_000
            else { return nil }
            answered.insert("rerun")
            result = ["startedAt": 1_800_000_002_000]
        case ("retry-stop", "workspace.setupInfo") where answered.contains("rerun"), ("retry-stopped", "workspace.setupInfo"):
            result = ["hasCommand": true, "state": "stopped", "truncated": false, "log": "Stopped retry"]
        case ("setup", "workspace.setupInfo"):
            result = ["hasCommand": true, "command": "pnpm install", "state": "failed", "truncated": false,
                      "log": answered.contains("rerun") ? "Second attempt failed" : "First attempt failed"]
        case ("file", "file.read"):
            result = ["kind": "error", "path": "notes.md", "bytes": 0, "error": "file no longer exists on disk"]
        default: return nil
        }
        return ["type": "WORKSPACE_RESPONSE", "requestId": id, "op": op, "result": result]
    }
}
#endif
