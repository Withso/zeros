#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    static let fieldCase: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "-fixture-field-choices") else { return nil }
        return arguments.dropFirst(flag + 1).first
    }()

    nonisolated static func fieldOptions(_ workspace: String, scenario: String) throws -> CloudAgentOptions {
        let now = Int(Date.now.timeIntervalSince1970 * 1000)
        let windows: [[String: Any]] = [
            ["id": "five-hour", "usedPercent": 38, "observedAt": now, "resetsAt": now + 3_600_000, "cycleId": "short"],
            ["id": "weekly", "usedPercent": 91, "observedAt": now, "resetsAt": now + 345_600_000, "cycleId": "week"],
        ]
        let usage: [String: Any] = ["provider": "claude", "plan": NSNull(), "windows": scenario == "key" ? [] : windows]
        let models: [[String: Any]] = [
            ["id": "claude-opus-5-5", "label": "Claude Opus 5.5", "effortLevels": ["medium", "high"],
             "defaultEffort": "medium", "supportsFast": true],
            ["id": "claude-haiku-4-5", "label": "Claude Haiku 4.5", "effortLevels": [], "supportsFast": false],
        ]
        let agents: [[String: Any]] = ["Claude", "Codex", "Cursor"].map { name in
            let available = name == "Claude" && scenario != "empty"
            var row: [String: Any] = ["id": name.lowercased(), "name": name, "available": available,
                                      "models": available ? models : [], "defaultModel": NSNull(), "usage": NSNull()]
            if available {
                row["defaultModel"] = "claude-opus-5-5"
                if scenario == "plan" || scenario == "key" { row["usage"] = usage }
            }
            return row
        }
        let answer: [String: Any] = ["workspaceId": workspace, "agents": agents, "defaultPermissionMode": "bypass",
                                     "permissionModes": [["id": "bypass", "label": "Full access"], ["id": "plan", "label": "Plan"]]]
        return try JSONDecoder().decode(CloudAgentOptions.self, from: JSONSerialization.data(withJSONObject: answer))
    }
}
#endif
