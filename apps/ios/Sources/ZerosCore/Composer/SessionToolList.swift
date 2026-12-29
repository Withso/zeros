import Foundation

/// A server whose tools this chat's agent can use, including ones that are off.
public struct SessionTool: Sendable, Equatable, Identifiable {
    public enum State: Sendable, CaseIterable {
        case connected, connecting, needsSignIn, failed, notVerified, off

        public var word: String {
            switch self {
            case .connected: "Connected"
            case .connecting: "Connecting"
            case .needsSignIn: "Needs you to sign in"
            case .failed: "Couldn't connect"
            case .notVerified: "Not verified"
            case .off: "Off"
            }
        }
    }

    public let id: String
    public let signInID: String?
    /// "Linear", or "Linear · Acme" when the organization has two of that name.
    public let name: String
    public let state: State
    /// Why, in the agent's own words.
    public let detail: String?
    public let toolCount: Int?
}

public struct CloudChatTools: Decodable, Sendable {
    fileprivate struct Tool: Decodable, Sendable {
        let id, name, state: String
        let enabled: Bool
    }
    fileprivate let tools: [Tool]
}

public struct SessionToolList: Sendable, Equatable {
    public private(set) var tools: [SessionTool]
    /// False while the agent hasn't reported every server.
    public let isComplete: Bool
    /// The workspace's own sentence about the list: "Claude reports its MCP servers after the next message starts."
    public let note: String?

    /// What the button counts: a server that is off isn't one the chat has.
    public var count: Int { tools.count { $0.state != .off } }

    /// The workspace's names for this question, the newest first. An older runtime knows only the later ones.
    static let operations = [
        "repositoryInventory", "labeledInventory", "countedInventory", "scopedInventory", "inventory", "list",
    ].map { "tools.session." + $0 }

    /// `execution` is the agent's run, whose id the workspace gives when a chat is opened there.
    static func params(workspaceID: String, agent: String, execution: String) -> [String: CloudJSONValue] {
        ["workspaceId": .string(workspaceID), "agentId": .string(agent), "sessionId": .string(execution)]
    }

    public var unverified: Self {
        var copy = self
        copy.tools = tools.map {
            guard $0.state == .connected || $0.state == .connecting else { return $0 }
            return SessionTool(id: $0.id, signInID: $0.signInID, name: $0.name, state: .notVerified, detail: nil, toolCount: nil)
        }
        return copy
    }

    public init(server: CloudChatTools) {
        tools = server.tools.map(Row.init).sorted(by: Row.precedes).map {
            SessionTool(id: $0.id, signInID: $0.id, name: $0.name, state: $0.state, detail: nil, toolCount: nil)
        }
        isComplete = false
        note = nil
    }

    public init(_ answer: CloudJSONValue) throws {
        let groups = answer["groups"]?.array
        let source = groups.map { $0.first { $0["kind"]?.string == "mcp" } ?? .object([:]) } ?? answer
        guard let entries = groups == nil ? answer["entries"]?.array : source["entries"]?.array ?? []
        else { throw UnreadableList() }

        let rows = entries.compactMap(Row.init)
        let doubled = Dictionary(rows.map { ($0.name, 1) }, uniquingKeysWith: +).filter { $0.value > 1 }
        tools = rows.sorted(by: Row.precedes).map { row in
            // Codex can have the same server once for the chat and once for each of its environments.
            let place = doubled[row.name] == nil ? "" : " (\(row.environment ?? "Thread"))"
            return SessionTool(id: row.id, signInID: row.signInID, name: row.name + place, state: row.state, detail: row.detail,
                               toolCount: row.toolCount)
        }
        isComplete = source["state"]?.string == "ready" && answer["state"]?.string == "ready"
        note = source["detail"]?.string ?? answer["detail"]?.string
    }

    private struct Row {
        let id, name: String
        let state: SessionTool.State
        var rank: Int {
            switch state {
            case .needsSignIn, .failed: 0
            case .connected, .connecting, .notVerified: 1
            case .off: 2
            }
        }
        let detail, environment: String?
        let toolCount: Int?
        let signInID: String?

        init(_ tool: CloudChatTools.Tool) {
            (id, name) = (tool.id, tool.name)
            if !tool.enabled || tool.state == "off" { state = .off }
            else { state = tool.state == "needs-auth" ? .needsSignIn : .notVerified }
            detail = nil
            environment = nil
            toolCount = nil
            signInID = tool.id
        }

        init?(_ entry: CloudJSONValue) {
            guard let id = entry["id"]?.string, let name = entry["label"]?.string ?? entry["name"]?.string
            else { return nil }
            (self.id, self.name) = (id, name)
            let canSignIn = entry["canAuthenticate"]?.bool == true
            state = switch entry["status"]?.string {
            case "connected", "available", "enabled", "loaded": .connected
            // Starts when the agent first needs it, so nobody has seen it work yet.
            case "deferred": .notVerified
            case "connecting": .connecting
            case "needs-auth": .needsSignIn
            case "error": canSignIn ? .needsSignIn : .failed
            case "unavailable": .failed
            case "disabled", "excluded": .off
            default: .notVerified
            }
            detail = entry["detail"]?.string
            environment = entry["environmentId"]?.string
            toolCount = entry["toolCount"]?.count
            // Codex hashes the environment into the row id. Only the original driver key names an extension.
            if id.hasPrefix("@env/") {
                let key = entry["name"]?.string ?? ""
                let suffix = key.split(separator: "_").last ?? ""
                signInID = UUID(uuidString: key) != nil || (key.contains("_") && suffix.count == 32 && suffix.allSatisfy(\.isHexDigit))
                    ? key : nil
            } else { signInID = id }
        }

        static func precedes(_ one: Row, _ other: Row) -> Bool {
            if one.rank != other.rank { return one.rank < other.rank }
            return one.name.precedes(other.name)
        }
    }
}

/// How full the agent's memory of this chat is. The workspace says it while the agent works and saves it nowhere, so
/// the app keeps the last one it heard for each chat.
public struct SessionUsage: Codable, Sendable, Equatable {
    /// In tokens. Each is nil until the agent says it.
    public private(set) var used: Int?
    public private(set) var size: Int?
    /// Where the agent makes room by itself.
    public private(set) var autoCompactAt: Int?

    public init() {}

    /// Takes a `usage_update`; any other update changes nothing and returns false. A field that is left out keeps its
    /// value.
    @discardableResult
    public mutating func take(_ update: CloudJSONValue) -> Bool {
        guard update["sessionUpdate"]?.string == "usage_update" else { return false }
        func tokens(_ key: String) -> Int? { update[key]?.count.flatMap { $0 >= 0 ? $0 : nil } }
        used = tokens("used") ?? used
        // The agent says 0 when it doesn't know how much fits.
        size = tokens("size").map { $0 == 0 ? nil : $0 } ?? size
        autoCompactAt = update["autoCompactAt"] == .null ? nil : tokens("autoCompactAt") ?? autoCompactAt
        return true
    }

    /// 0 to 100, or nil while either number is missing.
    public var percent: Int? {
        guard let used, let size else { return nil }
        return Int((min(1, Double(used) / Double(size)) * 100).rounded())
    }

    /// "124,000 of 200,000 tokens", or "124,000 tokens" when nobody knows how much fits.
    public func text(locale: Locale = .current) -> String? {
        guard let used else { return nil }
        func words(_ tokens: Int) -> String { tokens.formatted(.number.locale(locale)) }
        return size.map { "\(words(used)) of \(words($0)) tokens" } ?? words(used) + " tokens"
    }
}
