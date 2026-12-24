import Foundation

/// account-stream-v1: one WebSocket per signed-in device carrying change notices, never content. Mirrors the
/// control plane's account-stream contract and the Mac's account-stream client without importing either.
public enum AccountStreamContract {
    public static let feature = "account-stream-v1"
    public static let path = "/v2/cloud/account-stream"
    public static let subprotocol = "zeros.cloud.v2.account-stream.v1"
    public static let liveFeature = "live-v1"
    public static let renewFeature = "renew-v1"
    public static let reauthFeature = "reauth-v1"
    public static let idsPerRequest = 256
    public static let workspacesPerConnection = 512
    /// Below the server's 30 requests per stream per minute, with room for a resync.
    public static let requestsPerMinute = 24
    public static let followSpacing: TimeInterval = 3
    /// The server pings every 30 s; this much silence means the socket is gone.
    public static let silence: TimeInterval = 70
    public static let stable: TimeInterval = 60
    public static let reauthRefused = 4004

    /// Only a TLS socket on a Zeros host may carry the account's bearer.
    public static func offered(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), url.scheme == "wss", url.user == nil, url.password == nil,
              let host = url.host?.lowercased(), host.hasSuffix(".zeros.build"), url.path == path else { return nil }
        return url
    }
}

/// What the stream proves about one workspace's history right now, as the Mac's `accountStreamProvesHistory`.
public enum AccountStreamCoverage: Sendable, Equatable {
    /// An open, live stream whose last complete answer granted history: every later change arrives as a notice, and
    /// the answer itself named each chat's revision.
    case proven
    /// Followed, and an answer is on its way.
    case pending
    /// Nothing proven: not followed, refused, removed, answered without history or with more chats than it could
    /// name, paused, or no socket.
    case unproven
}

public enum AccountStreamLiveState: String, Codable, Sendable { case idle, queued, working, waiting, stopping, failed }

public struct AccountStreamChatRevision: Decodable, Sendable, Equatable {
    public let chatId: String
    public let revision: Int
    public let queueRevision: Int?
    public let live: Live?

    public struct Live: Decodable, Sendable, Equatable {
        public let revision: Int
        public let state: CloudResponseValue<AccountStreamLiveState>
    }
}

public struct AccountStreamAnswer: Decodable, Sendable, Equatable {
    public let workspaceId: String
    public let history: Bool
    public let receipts: Bool
    public let chats: [AccountStreamChatRevision]?
}

public enum AccountStreamServerFrame: Sendable, Equatable {
    case ready(live: Bool, features: [String])
    case state(String)
    case subscribed(id: String, workspaces: [AccountStreamAnswer], refused: [String], more: Bool)
    case messages(workspaceId: String, chatId: String, revision: Int)
    case receipt(workspaceId: String, chatId: String, revision: Int)
    case removed(workspaceId: String)
    case live(workspaceId: String, chatId: String, revision: Int, state: CloudResponseValue<AccountStreamLiveState>)
    case expiring
    case renewed(id: String)
    /// A frame type this client does not use. Clients ignore unknown frames, so the server can add new ones.
    case ignored

    private struct Envelope: Decodable { let type: String }
    private struct Ready: Decodable { let state: String; let features: [String]? }
    private struct State: Decodable { let state: String }
    private struct Subscribed: Decodable { let id: String; let workspaces: [AccountStreamAnswer]; let refused: [String]; let more: Bool }
    private struct Messages: Decodable { let workspaceId: String; let chatId: String; let revision: Int }
    private struct Receipt: Decodable {
        let workspaceId: String
        let frame: Frame
        struct Frame: Decodable { let chatId: String; let revision: Int }
    }
    private struct Removed: Decodable { let workspaceId: String }
    private struct Live: Decodable {
        let workspaceId: String
        let chatId: String
        let revision: Int
        let state: CloudResponseValue<AccountStreamLiveState>
    }
    private struct Answered: Decodable { let id: String }

    /// Throws for a known frame that does not match its schema; the client then reconnects.
    public static func parse(_ data: Data) throws -> Self {
        let decoder = JSONDecoder()
        switch try decoder.decode(Envelope.self, from: data).type {
        case "ready":
            let frame = try decoder.decode(Ready.self, from: data)
            return .ready(live: frame.state == "live", features: frame.features ?? [])
        case "state": return .state(try decoder.decode(State.self, from: data).state)
        case "subscribed":
            let frame = try decoder.decode(Subscribed.self, from: data)
            return .subscribed(id: frame.id, workspaces: frame.workspaces, refused: frame.refused, more: frame.more)
        case "messages":
            let frame = try decoder.decode(Messages.self, from: data)
            return .messages(workspaceId: frame.workspaceId, chatId: frame.chatId, revision: frame.revision)
        case "receipt":
            let frame = try decoder.decode(Receipt.self, from: data)
            return .receipt(workspaceId: frame.workspaceId, chatId: frame.frame.chatId, revision: frame.frame.revision)
        case "removed": return .removed(workspaceId: try decoder.decode(Removed.self, from: data).workspaceId)
        case "live":
            let frame = try decoder.decode(Live.self, from: data)
            return .live(workspaceId: frame.workspaceId, chatId: frame.chatId, revision: frame.revision, state: frame.state)
        case "expiring": return .expiring
        case "renewed", "reauthenticated": return .renewed(id: try decoder.decode(Answered.self, from: data).id)
        default: return .ignored
        }
    }
}

public struct AccountStreamTarget: Hashable, Sendable {
    public let organizationId: String
    public let workspaceId: String

    public init(organizationId: String, workspaceId: String) {
        self.organizationId = organizationId.lowercased()
        self.workspaceId = workspaceId.lowercased()
    }
}

public enum AccountStreamEffect: Sendable, Equatable {
    case send(String)
    /// A chat's committed history revision. The chat on screen reads it; others catch up when opened.
    case messages(AccountStreamTarget, chatId: String, revision: Int)
    case receipt(AccountStreamTarget, chatId: String, revision: Int)
    /// Access to this workspace ended: hide its data now.
    case removed(workspaceId: String)
    /// Notices may have been lost: read the chat on screen once.
    case resynced
    /// Every chat that is not idle, by workspace then chat, for each workspace the stream speaks for now. An empty one is
    /// at rest. One that is missing isn't known: the stream is away or hasn't answered for it.
    case live([String: [String: AccountStreamLiveState]])
    /// Ask for a fresh token and pass it to `renew(token:)`.
    case renew
    /// Send the follow set again at this time: the request budget is spent for now.
    case followAt(Date)
    /// What the stream proves may have changed: a socket opened or closed, a state frame, an answer or a removal.
    /// Ask `coverage(of:)` again.
    case coverageChanged
}

/// The stream's protocol state for one socket. It sends nothing on its own: every frame to send, and every notice
/// to apply, comes back as an effect, so the socket owner decides I/O and timing.
public struct AccountStreamFollower: Sendable {
    private var wanted: [String: String] = [:]
    private var excluded: Set<String> = []
    /// Still sent by the server, but not taken: one wanted again before it was told is asked for anew.
    private var leaving: Set<String> = []
    private var asked: Set<String> = []
    private var pages: [String: (workspaces: [String], answers: [String: AccountStreamAnswer?])] = [:]
    private var answered: Set<String> = []
    /// Answered workspaces whose last answer was complete (`chats` not null) and granted history.
    private var proven: Set<String> = []
    /// Answered workspaces whose last answer was complete while the server offered live states: a chat it didn't name
    /// is idle.
    private var liveAnswered: Set<String> = []
    private var liveChats: [String: [String: (revision: Int, state: AccountStreamLiveState)]] = [:]
    private var publishedLive: [String: [String: AccountStreamLiveState]] = [:]
    private var sentAt: [Date] = []
    private var lastFollow: Date = .distantPast
    private var requests = 0
    private var renewing: String?
    public private(set) var ready = false
    public private(set) var live = false
    private var liveOffered = false
    private var renewOffered = false
    private var reauthOffered = false

    public init() {}

    /// The workspaces Home shows, at most `workspacesPerConnection`. A changed set may ask again for what was refused.
    public mutating func follow(_ targets: [AccountStreamTarget], now: Date) -> [AccountStreamEffect] {
        var next: [String: String] = [:]
        for target in targets where next.count < AccountStreamContract.workspacesPerConnection {
            next[target.workspaceId] = target.organizationId
        }
        guard next != wanted else { return [] }
        for (id, org) in wanted where next[id] != org {
            forget(id)
            if asked.remove(id) != nil { leaving.insert(id) }
        }
        wanted = next
        excluded.removeAll()
        guard ready else { return [] }
        let wait = lastFollow.addingTimeInterval(AccountStreamContract.followSpacing)
        return wait > now ? [.followAt(wait)] : sendFollow(now: now) + liveEffect()
    }

    public func coverage(of workspaceId: String) -> AccountStreamCoverage {
        let id = workspaceId.lowercased()
        guard wanted[id] != nil, !excluded.contains(id) else { return .unproven }
        guard ready else { return .pending }
        guard live else { return .unproven }
        if proven.contains(id) { return .proven }
        return answered.contains(id) ? .unproven : .pending
    }

    /// Whether the stream proves one workspace's live states right now: open and live, offering them, and its last
    /// answer for the workspace named every chat. Then a chat with no live state is idle, not unknown. History
    /// coverage alone proves nothing about them: a server without live states still grants history.
    public func provesLive(of workspaceId: String) -> Bool {
        let id = workspaceId.lowercased()
        guard ready, live, liveOffered, wanted[id] != nil, !excluded.contains(id) else { return false }
        return liveAnswered.contains(id)
    }

    public mutating func opened() {
        let held = wanted
        self = AccountStreamFollower()
        wanted = held
    }

    public mutating func receive(_ frame: AccountStreamServerFrame, now: Date) -> [AccountStreamEffect] {
        switch frame {
        case let .ready(state, features):
            live = state
            liveOffered = features.contains(AccountStreamContract.liveFeature)
            renewOffered = features.contains(AccountStreamContract.renewFeature)
            reauthOffered = features.contains(AccountStreamContract.reauthFeature)
            guard !ready else { return liveEffect() }
            ready = true
            return sendFollow(now: now) + liveEffect()
        case .state("paused"):
            live = false
            return liveEffect()
        case .state("resync"):
            live = true
            asked.removeAll()
            leaving.removeAll()
            pages.removeAll()
            answered.removeAll()
            proven.removeAll()
            liveAnswered.removeAll()
            liveChats.removeAll()
            lastFollow = .distantPast
            return [.resynced] + sendFollow(now: now) + liveEffect()
        case .state:
            live = true
            return liveEffect()
        case let .subscribed(id, workspaces, refused, more):
            return answer(id, workspaces, refused: refused, more: more)
        case let .messages(workspaceId, chatId, revision):
            guard let target = followed(workspaceId) else { return [] }
            return [.messages(target, chatId: chatId, revision: revision)]
        case let .receipt(workspaceId, chatId, revision):
            guard let target = followed(workspaceId) else { return [] }
            return [.receipt(target, chatId: chatId, revision: revision)]
        case let .removed(workspaceId):
            let id = workspaceId.lowercased()
            excluded.insert(id)
            asked.remove(id)
            forget(id)
            return [.removed(workspaceId: id)] + liveEffect()
        case let .live(workspaceId, chatId, revision, state):
            let id = workspaceId.lowercased()
            guard liveOffered, followed(id) != nil, case .known(let known) = state else { return [] }
            if let held = liveChats[id]?[chatId], held.revision >= revision { return [] }
            liveChats[id, default: [:]][chatId] = (revision, known)
            return liveEffect()
        case .expiring:
            guard renewOffered || reauthOffered, renewing == nil else { return [] }
            renewing = ""
            return [.renew]
        case let .renewed(id):
            if renewing == id { renewing = nil }
            return []
        case .ignored:
            return []
        }
    }

    /// A fresh token for the same session keeps this socket. Without one the 4002 close takes the reconnect path.
    public mutating func renew(token: String?, now: Date) -> [AccountStreamEffect] {
        guard renewing == "", let token else {
            renewing = nil
            return []
        }
        requests += 1
        let id = "r\(requests)"
        renewing = id
        sentAt.append(now)
        return [.send(Self.encode(["type": reauthOffered ? "reauthenticate" : "renew", "id": id, "token": token]))]
    }

    /// Resend what the budget now allows, after a `followAt`.
    public mutating func resumeFollow(now: Date) -> [AccountStreamEffect] { ready ? sendFollow(now: now) : [] }

    private func followed(_ workspaceId: String) -> AccountStreamTarget? {
        let id = workspaceId.lowercased()
        guard let org = wanted[id], asked.contains(id), !excluded.contains(id) else { return nil }
        return AccountStreamTarget(organizationId: org, workspaceId: id)
    }

    private mutating func forget(_ id: String) {
        answered.remove(id)
        proven.remove(id)
        liveAnswered.remove(id)
        liveChats[id] = nil
    }

    private mutating func answer(_ id: String, _ workspaces: [AccountStreamAnswer], refused: [String],
                                 more: Bool) -> [AccountStreamEffect] {
        guard var page = pages[id] else { return [] }
        for item in workspaces {
            let key = item.workspaceId.lowercased()
            let held = page.answers[key]
            if item.chats == nil || held == .some(nil) {
                page.answers[key] = .some(nil)
            } else {
                let earlier = held??.chats ?? []
                page.answers[key] = AccountStreamAnswer(workspaceId: key, history: item.history, receipts: item.receipts,
                                                        chats: earlier + (item.chats ?? []))
            }
        }
        guard !more else {
            pages[id] = page
            return []
        }
        pages[id] = nil
        var effects: [AccountStreamEffect] = []
        for workspace in refused.map({ $0.lowercased() }) {
            excluded.insert(workspace)
            asked.remove(workspace)
            forget(workspace)
        }
        for (workspace, answer) in page.answers {
            guard let org = wanted[workspace], !excluded.contains(workspace) else { continue }
            answered.insert(workspace)
            guard let answer, let chats = answer.chats else {
                proven.remove(workspace)
                liveAnswered.remove(workspace)
                continue
            }
            if answer.history { proven.insert(workspace) } else { proven.remove(workspace) }
            let target = AccountStreamTarget(organizationId: org, workspaceId: workspace)
            if answer.history {
                for chat in chats where chat.revision > 0 {
                    effects.append(.messages(target, chatId: chat.chatId, revision: chat.revision))
                }
            }
            guard liveOffered else { continue }
            liveAnswered.insert(workspace)
            // The answer is complete for this workspace: a chat it does not name is idle. A live frame that arrived
            // while it was paged can be newer, so the higher revision wins.
            var next: [String: (revision: Int, state: AccountStreamLiveState)] = [:]
            for chat in chats {
                if let live = chat.live, case .known(let state) = live.state { next[chat.chatId] = (live.revision, state) }
            }
            for (chat, held) in liveChats[workspace] ?? [:] where held.revision > (next[chat]?.revision ?? 0) {
                next[chat] = held
            }
            liveChats[workspace] = next
        }
        return effects + liveEffect()
    }

    private mutating func sendFollow(now: Date) -> [AccountStreamEffect] {
        sentAt.removeAll { $0 <= now.addingTimeInterval(-60) }
        var room = AccountStreamContract.requestsPerMinute - sentAt.count
        let add = wanted.keys.filter { !asked.contains($0) && !excluded.contains($0) }.sorted()
        let remove = leaving.sorted()
        var effects: [AccountStreamEffect] = []
        for batch in remove.chunks(AccountStreamContract.idsPerRequest) where room > 0 {
            room -= 1
            requests += 1
            leaving.subtract(batch)
            sentAt.append(now)
            effects.append(.send(Self.encode(["type": "unsubscribe", "id": "u\(requests)", "workspaces": batch])))
        }
        var pending = remove.count > 0 && room <= 0
        for batch in add.chunks(AccountStreamContract.idsPerRequest) {
            guard room > 0 else {
                pending = true
                break
            }
            room -= 1
            requests += 1
            let id = "s\(requests)"
            asked.formUnion(batch)
            pages[id] = (batch, [:])
            sentAt.append(now)
            var frame: [String: Any] = ["type": "subscribe", "id": id, "workspaces": batch]
            if liveOffered { frame["live"] = true }
            effects.append(.send(Self.encode(frame)))
        }
        if !effects.isEmpty { lastFollow = now }
        if pending, let oldest = sentAt.first { effects.append(.followAt(oldest.addingTimeInterval(60))) }
        return effects
    }

    private mutating func liveEffect() -> [AccountStreamEffect] {
        var snapshot: [String: [String: AccountStreamLiveState]] = [:]
        if live {
            for (workspace, chats) in liveChats where answered.contains(workspace) {
                snapshot[workspace] = chats.compactMapValues { $0.state == .idle ? nil : $0.state }
            }
        }
        guard snapshot != publishedLive else { return [] }
        publishedLive = snapshot
        return [.live(snapshot)]
    }

    private static func encode(_ frame: [String: Any]) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }
}

private extension Array {
    func chunks(_ size: Int) -> [[Element]] {
        stride(from: 0, to: count, by: size).map { Array(self[$0..<Swift.min($0 + size, count)]) }
    }
}
