#if DEBUG
import Foundation

/// Replies from the example workspace for a finished turn with helpers and for a new answer arriving in pieces.
nonisolated enum FixtureDock {
    static let agents = ProcessInfo.processInfo.arguments.contains("-fixture-dock-agents")
    static let stream = ProcessInfo.processInfo.arguments.contains("-fixture-dock-stream")
    static let question = ProcessInfo.processInfo.arguments.contains("-fixture-dock-question")
    static let working = ProcessInfo.processInfo.arguments.contains("-fixture-dock-working")
    private static let start = Int(Date().timeIntervalSince1970 * 1000) - 125_000
    private static let helpers = [("notes", "Notebook", "Reading notebook.md"), ("examples", "Examples", "Checking the examples")]

    private static func task(_ index: Int) -> [String: Any] {
        let (id, name, summary) = helpers[index]
        return ["taskId": id, "taskType": "local_agent", "name": name, "summary": summary,
                "startedAt": start + 1_000 * index, "updatedAt": start + 124_000]
    }

    static func loaded(_ request: String, active: Bool) -> [String: Any] {
        let tasks = agents ? helpers.indices.map(task) : []
        return ["type": "AGENT_SESSION_LOADED", "requestId": request, "agentId": "claude", "executionId": "exec-7",
                "sessionId": "exec-7", "promptActive": active,
                "response": ["backgroundTasks": ["tasks": tasks, "waiting": false] as [String: Any]]]
    }

    private static func row(_ id: String, _ time: Int, kind: String = "text", _ payload: [String: Any]) throws -> [String: Any] {
        let data = try JSONSerialization.data(withJSONObject: payload, options: .sortedKeys)
        return ["msgId": id, "createdAt": time, "kind": kind, "payload": String(decoding: data, as: UTF8.self)]
    }

    static func history(_ index: Int) throws -> [String: Any] {
        let id = "plan-\(index + 1)"
        let result: [String: Any]
        switch index {
        case 0:
            result = try row(id, start - 1_000, ["role": "user", "text": "What changed in the notebook?",
                "turnSummary": ["status": "completed", "agentId": "claude", "startedAt": start - 1_000, "endedAt": start + 4_000]])
        case 1...4 where agents:
            let number = (index - 1) / 2
            let (key, name, _) = helpers[number]
            let time = start + number * 1_000
            if index.isMultiple(of: 2) {
                result = try row(id, time, kind: "tool", ["toolCallId": key, "toolKind": "background_task",
                    "title": "Background Task", "status": "in_progress", "rawInput": task(number)])
            } else {
                result = try row(id, time, kind: "tool", ["toolCallId": "check-" + key, "toolKind": "subagent",
                    "title": name, "status": "in_progress", "rawInput": ["description": name, "run_in_background": true,
                        "prompt": "Check the \(key) for inconsistencies.", "subagent_type": "general-purpose"],
                    "rawOutput": ["status": "async_launched", "agentId": key]])
            }
        default:
            result = try row(id, start + 4_000, ["role": "agent", "phase": "final_answer", "text": report])
        }
        return result.merging(["index": index]) { $1 }
    }

    private static let report = """
        The notebook now has a summary at the beginning of each section. You can scan the headings and open a section to read the original notes.

        **What changed**

        The first sentence of each note used to double as its title. A long sentence could fill the entire list, especially when you increased the text size. The title now has its own line.

        Notes without titles use the first line of the body. Blank lines at the top are skipped, and an empty page keeps its place until you add something.

        **Examples**

        I checked a notebook with one long entry and another with several short ones. The first now shows a short heading. The second keeps its original order, including entries with matching dates.

        A link to a particular note opens the same entry after a rename. Changing the summary leaves the original link alone.

        **Checks**

        I also ran the examples with a blank entry, a multiline title and a pasted list. Each entry kept its text when I closed the notebook and opened it again.

        The notebook checks passed.
        """

    private static let first = """
        Start with a copy of the notebook. Pick a section with at least three notes and expand the first entry. Compare its heading with the first nonempty line of the original.

        Next, make the text larger and open the same section. The summary should wrap below the heading without covering the next entry.

        The title should stay visible.
        """

    private static let rest = """


        **Check an empty entry**

        Create a blank note between two existing notes. Switch to another section, then return. The blank note should still be in the middle and the two surrounding summaries should be unchanged.

        Add a sentence and leave a blank line before it. The summary should start with the sentence. Remove the sentence again and make sure the empty entry keeps its position.

        **Check a shared link**

        Copy a link to the last note. Rename the note and paste the link into a different section. Follow it and compare the text with the original entry.

        **Check the saved copy**

        Close the notebook and open it again. Read the headings in order, then expand each one. You should see the same text and the same links as before.

        The original notes should still be there.
        """

    /// The first live window overlaps saved history. Later replies update the same answer ID.
    static func messages(_ op: String, step: Int) throws -> [String: Any] {
        let opening = try row("verify", start + 125_000, ["role": "user", "text": "How do I verify the summary?"])
        var ids = ["plan-6", "verify"]
        var rows: [[String: Any]] = []
        if op == "messages.window" {
            var previous = try history(5)
            previous["index"] = nil
            rows = [previous, opening]
        }
        if step >= 2 {
            ids.append("answer")
            rows.append(try row("answer", start + 126_000, ["role": "agent", "text": step == 2 ? first : first + rest,
                                                            "updatedAt": start + 126_000 + step]))
        }
        return ["messages": rows, "ids": ids, "messageFeed": ["epoch": "notes", "sequence": step]]
    }
}
#endif
