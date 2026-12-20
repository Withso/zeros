import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The top of a chat's history says when and where its session began.
struct SessionStartTests {
    private func fields(_ object: [String: Any]) throws -> [String: CloudJSONValue] {
        try JSONDecoder().decode([String: CloudJSONValue].self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func options() throws -> CloudAgentOptions {
        let object: [String: Any] = [
            "workspaceId": "w", "defaultPermissionMode": "bypass", "permissionModes": [["id": "bypass", "label": "Full access"]],
            "agents": [["id": "claude", "name": "Claude", "available": true, "defaultModel": "claude-opus-5-5",
                        "models": [["id": "claude-opus-5-5", "label": "Claude Opus 5.5", "effortLevels": []]]]],
        ]
        return try JSONDecoder().decode(CloudAgentOptions.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func theMacsMillisecondsAndAnISOStringBothReadAsTheStart() throws {
        #expect(SessionStartText.started(try fields(["createdAt": 1_796_832_720_000]))
            == Date(timeIntervalSince1970: 1_796_832_720))
        #expect(SessionStartText.started(try fields(["createdAt": "2026-12-09T16:12:00.000Z"]))
            == Date(timeIntervalSince1970: 1_796_832_720))
        #expect(SessionStartText.started(try fields([:])) == nil)
        #expect(SessionStartText.started(try fields(["createdAt": 0])) == nil)
    }

    /// As on the Send board: "In the cloud · Claude Code · Opus 5.5", the agent by its full name and the model without
    /// the agent's name in front.
    @Test func thePlaceUsesTheWorkspacesNamesForAgentAndModel() throws {
        let chat = try fields(["agentId": "claude", "agentName": "Claude Code", "model": "claude-opus-5-5"])
        #expect(SessionStartText.place(chat, options: try options()) == "In the cloud · Claude Code · Opus 5.5")
        // A larger context window is the same model.
        let wide = try fields(["agentId": "claude", "model": "claude-opus-5-5[1m]"])
        #expect(SessionStartText.place(wide, options: try options()) == "In the cloud · Claude Code · Opus 5.5")
    }

    /// Without the workspace's list the chat's own words stand, and a model id is never shown raw.
    @Test func withoutTheWorkspacesListThePlaceUsesWhatTheChatSaved() throws {
        let chat = try fields(["agentId": "claude", "agentName": "Claude Code", "model": "claude-opus-5-5"])
        #expect(SessionStartText.place(chat, options: nil) == "In the cloud · Claude Code · Opus 5.5")
        let unknown = try fields(["agentId": "gemini", "agentName": "Gemini", "model": "gemini-3"])
        #expect(SessionStartText.place(unknown, options: nil) == "In the cloud · Gemini · gemini-3")
        #expect(SessionStartText.place(try fields([:]), options: nil) == "In the cloud")
    }
}
