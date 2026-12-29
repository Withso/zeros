import Foundation
import ZerosCore

/// Who wrote the messages of a workspace that you share, for the name over a teammate's message.
nonisolated protocol SessionSenderReads: Sendable {
    /// The ids of the people who sent these messages, by message. One that nobody is known for isn't in it.
    func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String]
    /// The names of the organization's people, by their ids.
    func memberNames(_ owner: OrganizationKey) async throws -> [String: String]
}

/// Reading scripts in tests that never ask for these. `@concurrent`, because an actor that takes one of these from here
/// crashes as it is called when Xcode 27.0 built it.
extension SessionSenderReads {
    @concurrent nonisolated func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String] {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func memberNames(_ owner: OrganizationKey) async throws -> [String: String] {
        throw ShellError.missingFixture
    }
}

extension LiveTransport {
    func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String] {
        var request = try CloudWorkspaceAPI.request(to: workspace(key.workspace).appending(component: "history"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(SessionSendersRequest(chatID: key.chatID, messages: messages))
        let reply: CloudHistoryReply<SessionSendersAnswer> = try await read(.senders, request, key.workspace.account)
        if let owner = reply.workspace, owner.id != key.workspace.workspaceID || owner.organizationId != key.workspace.organizationID {
            throw ShellError.mismatchedOwner
        }
        return reply.result.senders.compactMapValues { $0?.userId }
    }

    func memberNames(_ owner: OrganizationKey) async throws -> [String: String] {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/organizations").appending(component: owner.organizationID).appending(component: "members")
        let list: SessionMemberList = try await read(.members, CloudWorkspaceAPI.request(to: url), owner.account)
        return list.names
    }
}

nonisolated struct SessionSendersRequest: Encodable, Sendable {
    struct Parameters: Encodable, Sendable {
        let chatId: String
        let userMessageIds: [String]
    }
    let op = "messages.senders"
    let params: Parameters

    init(chatID: String, messages: [String]) { params = Parameters(chatId: chatID, userMessageIds: messages) }

    private enum CodingKeys: String, CodingKey { case op, params }
}

nonisolated struct SessionSendersAnswer: Codable, Sendable {
    struct Sender: Codable, Sendable { let userId: String }
    let senders: [String: Sender?]
}

nonisolated struct SessionMemberList: Decodable, Sendable {
    struct Member: Decodable, Sendable {
        let id: String
        let email: String?
        let display_name: String?
    }
    let members: [Member]

    /// By their name, else by the part of their address before the "@", as on the Mac.
    var names: [String: String] {
        var names: [String: String] = [:]
        for member in members {
            let name = member.display_name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let address = member.email?.split(separator: "@").first.map(String.init)
            names[member.id] = name.isEmpty ? address ?? String(localized: "Teammate") : name
        }
        return names
    }
}

/// Asks for the names a page needs, each message once. What fails is asked again later, with the page after that.
@MainActor
final class SessionSenderBook {
    /// The server takes no more at once.
    static let most = 200
    /// How long a failed or unanswered question rests.
    static let rest: TimeInterval = 30

    private let reads: any SessionSenderReads
    private let key: ChatCacheKey
    private let now: () -> Date
    private var people: [String: String] = [:]
    private let cache: (any ChatCache)?
    private let page: ChatCacheRead?
    var mine: Set<String> { Set(people.compactMap { $0.value == key.workspace.account.accountID ? $0.key : nil }) }
    private var names: [String: String]?
    private var asked: [String: Date] = [:]

    init(key: ChatCacheKey, reads: any SessionSenderReads, now: @escaping () -> Date = Date.init,
         cache: (any ChatCache)? = nil, page: ChatCacheRead? = nil) {
        self.cache = cache
        self.page = page
        people = page?.senders ?? [:]
        self.key = key
        self.reads = reads
        self.now = now
    }

    /// The message list only needs the IDs, even when no member names are available.
    @discardableResult func identify(_ messages: [String]) async -> Bool {
        let time = now()
        let open = messages.filter { id in
            people[id] == nil && asked[id].map { time.timeIntervalSince($0) >= Self.rest } ?? true
        }
        guard !open.isEmpty else { return names == nil && !people.isEmpty }
        for id in open { asked[id] = time }
        for start in stride(from: 0, to: open.count, by: Self.most) {
            let some = Array(open[start..<min(start + Self.most, open.count)])
            if Task.isCancelled { return false }
            guard let found = try? await reads.senders(key, of: some) else { continue }
            people.merge(found) { $1 }
            if let page { try? await cache?.rememberSenders(found, for: page) }
        }
        return true
    }

    /// The names over these messages, or nil when there is nothing new to say.
    func look(up messages: [String]) async -> [String: String]? {
        guard await identify(messages) else { return nil }
        let me = key.workspace.account.accountID
        guard people.values.contains(where: { $0 != me }) else { return nil }
        if names == nil || people.values.contains(where: { $0 != me && names?[$0] == nil }) {
            names = (try? await reads.memberNames(OrganizationKey(account: key.workspace.account, organizationID: key.workspace.organizationID))) ?? names
        }
        // Without the list of people nobody is named, so that a wrong name never flashes.
        guard let names else { return nil }
        return people.filter { $0.value != me }.mapValues { names[$0] ?? String(localized: "Former member") }
    }
}

nonisolated extension CloudWorkspaceDocument {
    /// Other people can write here too. The server sends these only for a workspace that is shared.
    var isShared: Bool { viewerRole != nil || canExecute != nil || following != nil }
}
