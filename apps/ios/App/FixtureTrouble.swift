#if DEBUG
import Foundation
import ZerosCore

/// Planning session as another device left it. This phone has no local send for the opening.
nonisolated enum FixtureTrouble: String, CaseIterable {
    case limit, creator, mine, refused, mineRefused, plan, weekly, compact, failedCompact, superseded, shared, slept, silent, stopped, tool, reconnecting

    static let chosen = allCases.first { ProcessInfo.processInfo.arguments.contains("-fixture-trouble-" + $0.rawValue) }
    static let creatorID = "11111111-aaaa-4111-8111-111111111111"
    private static let now = Int(Date().timeIntervalSince1970 * 1000)
    private static let reset = now + 15_000
    private static let request = "Check the notebook"
    private var agent: String { canCompact || self == .shared ? "cursor" : "claude" }
    var canCompact: Bool { self == .compact || self == .failedCompact || self == .superseded }
    var cause: String? {
        switch self {
        case .slept: "idle_stop"
        case .silent: "worker_silent"
        case .stopped: "user"
        default: nil
        }
    }

    func configure(_ workspace: inout [String: Any]) {
        if self == .creator || self == .refused || self == .shared {
            workspace["creatorUserId"] = Self.creatorID
            workspace["viewerRole"] = "member"
            workspace["teamWriting"] = 1
            workspace["canExecute"] = true
        } else if canCompact {
            workspace["viewerRole"] = nil
        }
    }

    func chat(compacted: Bool) -> [String: Any] {
        let count = cause != nil || self == .refused || self == .mineRefused || self == .plan || self == .weekly ? 1 : 2
        return ["id": "chat-1", "title": "Planning session", "agentId": agent,
                "model": agent == "cursor" ? "auto" : "claude-opus-5-5",
                "historyCache": ["revision": compacted ? 2 : 1, "messageCount": count + (compacted ? (self == .superseded ? 2 : 1) : 0)]]
    }

    func row(_ index: Int) throws -> [String: Any] {
        let time = Self.now + index
        let id = ["request", "failure:request", "compact-1", "newer"][index]
        let kind = ["text", "error_notice", "tool", "text"][index]
        var fields: [String: Any] = ["id": id, "kind": kind, "createdAt": time]
        if index == 0 {
            let status: String = switch self {
            case .reconnecting: "running"
            case .tool, .plan, .weekly, .refused, .mineRefused, .compact: "completed"
            default: cause == nil ? "failed" : "cancelled"
            }
            var summary: [String: Any] = ["agentId": agent, "status": status, "startedAt": time]
            if self == .compact { summary["stopReason"] = "max_turn_requests" }
            if status != "running" { summary["endedAt"] = time + 1 }
            fields["role"] = "user"
            fields["text"] = Self.request
            fields["turnSummary"] = summary
            if cause != nil {
                fields["attachments"] = [["attachmentId": "photo", "delivery": "reference", "diskPath": "files/view.jpg",
                                          "name": "view.jpg", "mimeType": "image/jpeg", "kind": "image", "size": 123]]
            }
        } else if index == 3 {
            fields["role"] = "user"
            fields["text"] = "Leave it alone"
        } else if index == 2 {
            fields["toolKind"] = "compaction"
            fields["toolCallId"] = id
            fields["title"] = "Context compacted"
            fields["rawInput"] = ["trigger": "manual"]
            fields["status"] = self == .failedCompact ? "failed" : "completed"
        } else if self == .tool || self == .reconnecting {
            fields["severity"] = "warning"
            fields["recoverable"] = true
            fields["code"] = self == .tool ? "mcp-tool-call" : "api_retry"
            fields["message"] = self == .tool ? "Linear needs sign-in. Connect the server to continue." : "Reconnecting to the provider."
            if self == .tool {
                fields["cloud"] = ["source": "mcp", "reason": "sign-in-required", "serverId": "88888888-8888-4888-8888-888888888888"]
            }
        } else {
            fields["severity"] = "error"
            fields["message"] = "The agent could not complete this request."
            let reason = self == .limit ? "rate-limited" : "auth-required"
            fields["turnFailure"] = ["turnId": "request", "kind": agent == "cursor" ? "protocol-error" : reason]
            if agent == "cursor" {
                fields["code"] = "context_length_exceeded"
            } else {
                var cloud = ["source": "provider", "provider": agent, "reason": reason]
                if self == .limit { fields["limitResetsAt"] = Self.reset }
                else { cloud["loginRequiredFrom"] = self == .mine ? "self" : "creator" }
                fields["cloud"] = cloud
            }
        }
        var row: [String: Any] = ["index": index, "msgId": id, "kind": kind, "createdAt": time,
                                  "payload": String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)]
        if agent == "cursor", index == 1 { row["contextFull"] = true }
        return row
    }

    func loaded(request: String) -> [String: Any] {
        ["type": "AGENT_SESSION_LOADED", "requestId": request, "agentId": agent, "sessionId": "exec-1",
         "executionId": "exec-1", "promptActive": self == .reconnecting, "canCompact": canCompact]
    }

    func options(_ agents: inout [[String: Any]]) {
        if agent == "cursor" {
            agents[2]["available"] = true
            agents[2]["defaultModel"] = "auto"
            agents[2]["models"] = [["id": "auto", "label": "Auto", "effortLevels": []] as [String: Any]]
        }
        guard self == .plan || self == .weekly else { return }
        func window(_ id: String, _ used: Int) -> [String: Any] {
            ["id": id, "usedPercent": used, "resetsAt": Self.now + 3_600_000, "observedAt": Self.now, "cycleId": "cycle-" + id]
        }
        let windows = [window("five-hour", 90), window("weekly", self == .weekly ? 96 : 89)]
        agents[0]["usage"] = ["provider": agent, "plan": NSNull(), "windows": windows] as [String: Any]
        agents[1]["usage"] = ["provider": "codex", "plan": NSNull(), "windows": [window("weekly", 99)]] as [String: Any]
        agents[2]["usage"] = NSNull()
    }

    /// The first page alone would point at an older turn.
    static func receipts(_ key: ChatCacheKey, query: CloudPromptListQuery, cause: String) -> [String: Any] {
        let first = query.after == "0"
        let receipt = ["workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": first ? "older" : "request",
                       "sequence": first ? "1" : "2", "epoch": "0", "acceptedAt": "2026-01-01T00:00:00.000Z", "workspaceState": "running"]
        let item: [String: Any] = ["receipt": receipt, "state": "cancelled", "payload": NSNull(), "cancelRequested": true,
                                   "cancelCause": first ? "user" : cause]
        return ["epoch": "0", "items": [item], "nextAfter": first ? "1" as Any : NSNull(), "queueRevision": 2]
    }

    func accepts(_ prompt: CloudPromptRequest, compacted: Bool) -> Bool {
        if self == .limit, Int(Date().timeIntervalSince1970 * 1000) < Self.reset { return false }
        if canCompact, !compacted || self == .failedCompact { return false }
        if cause != nil {
            let original = PromptAttachment.recover(prompt)
            return original.text.hasSuffix(Self.request) && original.attachments.map(\.id) == ["photo"]
        }
        return true
    }
}

extension FixtureTransport {
    func members(_ owner: OrganizationKey) throws -> [CloudMember] {
        guard FixtureTrouble.chosen != nil else { throw ShellError.missingFixture }
        let member = ["id": FixtureTrouble.creatorID, "display_name": "Maya"]
        return try JSONDecoder().decode([CloudMember].self, from: JSONEncoder().encode([member]))
    }
}
#endif
