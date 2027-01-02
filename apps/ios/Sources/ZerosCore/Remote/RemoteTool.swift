import Foundation

extension Dictionary where Key == String, Value == CloudJSONValue {
    mutating func projectTool(stored: Bool) throws {
        _ = try text("toolCallId", max: stored ? 1024 : 128)
        if self["sessionUpdate"] != "tool_call_update" || self["title"] != nil {
            _ = try text("title", min: 0, max: 4096)
        }
        if !stored { self["toolKind"] = removeValue(forKey: "kind") }
        if self["toolKind"] != nil {
            try one("toolKind", "read edit delete move search list web_search execute think fetch switch_mode subagent task mcp question skill tool_search task_create task_update background_task compaction model_switch budget_stop harness_switch other")
        }
        if self["status"] != nil { try one("status", "pending in_progress completed failed") }
        if self["locations"] != nil {
            for location in try list("locations", max: 32) {
                let fields = try location.fields("path line")
                try fields.checkPath(stored: stored)
                if fields["line"] != nil { _ = try fields.int("line", in: 1...remoteMaxInt) }
            }
        }
        let locations = self["locations"]?.array ?? []
        if self["toolKind"] == "read", locations.count == 1 { self["rawInput"] = ["file_path": locations[0]["path"] ?? ""] }
        // A plan travels as the text of the step that shows it, until someone has decided.
        let isPlan = !stored && self["title"] == "ExitPlanMode" && self["status"] != "completed" && self["status"] != "failed"
        let plan = isPlan && self["content"]?.array?.first?["type"] == "text" ? self["content"]?.array?.first?["text"] : nil
        if self["content"] != nil {
            self["content"] = .array(try list("content", max: 16).map { item in
                if item["type"] == "text" {
                    _ = try item.fields("type text").text("text", min: 0, max: 16_384)
                    return ["type": "content", "content": item]
                }
                guard item["type"] == "diff" else { throw RemoteError.invalid }
                let fields = try item.fields("type path oldText newText")
                try fields.checkPath(stored: stored)
                _ = try fields.text("newText", min: 0, max: 65_536)
                if fields["oldText"] != nil { _ = try fields.text("oldText", min: 0, max: 65_536) }
                return item
            })
        }
        if let todos = self["todos"] {
            for item in try list("todos", max: 64) {
                let fields = try item.fields("status content")
                _ = try fields.text("content", min: 0)
                try fields.one("status", "pending in_progress completed")
            }
            self["rawInput"] = ["todos": todos]
            self["todos"] = nil
        }
        if let plan {
            self["rawInput"] = ["plan": plan]
            self["content"] = []
        }
        if let stamp = removeValue(forKey: "questionStamp") {
            let fields = try stamp.fields("outcome summary answers")
            try fields.one("outcome", "answered declined skipped")
            if fields["summary"] != nil { _ = try fields.text("summary", min: 0, max: 4096) }
            if fields["answers"] != nil {
                for item in try fields.list("answers", max: 64) {
                    let answer = try item.fields("prompt value")
                    for key in ["prompt", "value"] { _ = try answer.text(key, min: 0, max: 4096) }
                }
            }
            self["rawOutput"] = ["zerosQuestion": stamp]
        }
    }

    private func checkPath(stored: Bool) throws {
        let path = try text("path", max: 4096)
        let relative = path.hasPrefix("~/") && !stored ? String(path.dropFirst(2)) : path
        let parts = relative.split(separator: "/")
        guard !relative.hasPrefix("/"), !path.contains("\\"), !path.contains("\0"), !parts.contains(".."),
              parts.contains(where: { $0 != "." }), path != "~", !(stored && path.hasPrefix("~/")),
              // A live path refuses a drive. Stored history refuses every name that could be a link.
              path.prefixMatch(of: stored ? #/[a-zA-Z][a-zA-Z0-9+.\-]*:/# : #/[a-zA-Z]:/#) == nil else { throw RemoteError.invalid }
    }
}
