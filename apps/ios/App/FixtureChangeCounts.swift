#if DEBUG
import Foundation

extension FixtureTransport {
    static let changeCount = ProcessInfo.processInfo.arguments.contains("-fixture-change-count")

    /// The first launch's disk write stays pending until the test opens the untracked file.
    static let allowCountSave = AsyncStream<Void>.makeStream()
    static let countSaved = AsyncStream<Void>.makeStream()

    /// Two launches share a disk cache only within their own screen test.
    static var countEnvironment: String {
        guard changeCount, let run = ProcessInfo.processInfo.environment["FIXTURE_COUNT_RUN"] else { return "fixture" }
        return "fixture-" + run
    }

    static func editRow(_ index: Int) -> [String: Any] {
        let edit = SessionSample.Message.tool("Edit", kind: "edit", input: ["file_path": "notebook.md"], id: "plan-5")
        return ["index": index, "msgId": edit.id, "kind": edit.kind, "payload": edit.payload, "createdAt": 1_700_000_000_004]
    }
}

extension FixtureBridge {
    static func changeAnswer(_ frame: [String: Any]) -> [String: Any]? {
        guard let op = frame["op"] as? String, let id = frame["id"] as? String, !FixtureTransport.asleep else { return nil }
        let lines = ProcessInfo.processInfo.arguments.contains("-fixture-dock-lines")
        let result: [String: Any]
        switch op {
        case "git.diff" where lines:
            var files: [[String: Any]] = [
                ["path": "notebook.md", "status": "modified", "additions": 100, "deletions": 80],
                ["path": "tests.md", "status": "modified", "additions": 40, "deletions": 25],
                ["path": "notes.md", "status": "added", "additions": 9, "deletions": 0],
            ]
            if FixtureDock.agents {
                files[0]["additions"] = 94
                files.append(["path": "summary.md", "status": "added", "additions": 6, "deletions": 0])
            }
            result = ["hunks": [], "summary": true, "files": files]
        case "git.diff":
            result = ["hunks": [], "summary": true, "files": [["path": "notebook.md", "status": "modified"],
                                                               ["path": "tests.md", "status": "added"]]]
        case "file.read": result = ["kind": "text", "content": "New notes\n"]
        case "git.status": result = ["staged": [], "unstaged": [], "untracked": lines ? [] : ["notes.md"], "conflicted": []]
        default: return nil
        }
        return ["type": "WORKSPACE_RESPONSE", "requestId": id, "op": op, "result": result]
    }
}
#endif
