#if DEBUG
import Foundation

extension FixtureTransport {
    static let changeCount = ProcessInfo.processInfo.arguments.contains("-fixture-change-count")

    static func editRow(_ index: Int) -> [String: Any] {
        let edit = SessionSample.Message.tool("Edit", kind: "edit", input: ["file_path": "notebook.md"], id: "plan-5")
        return ["index": index, "msgId": edit.id, "kind": edit.kind, "payload": edit.payload, "createdAt": 1_700_000_000_004]
    }
}

extension FixtureBridge {
    static func changeAnswer(_ frame: [String: Any]) -> [String: Any]? {
        guard let op = frame["op"] as? String, let id = frame["id"] as? String, !FixtureTransport.asleep else { return nil }
        let result: [String: Any]
        switch op {
        case "git.diff":
            result = ["hunks": [], "summary": true, "files": [["path": "notebook.md", "status": "modified"],
                                                               ["path": "tests.md", "status": "added"]]]
        case "git.status": result = ["staged": [], "unstaged": [], "untracked": ["notes.md"], "conflicted": []]
        default: return nil
        }
        return ["type": "WORKSPACE_RESPONSE", "requestId": id, "op": op, "result": result]
    }
}
#endif
