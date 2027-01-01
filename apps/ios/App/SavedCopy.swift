import Foundation
import ZerosCore

/// Who the account is, as last read. A saved sign-in opens on it while the server can't be reached (Access board,
/// Opening the app), and it goes with the account's store at sign-out.
nonisolated enum SavedIdentity {
    static let name = "identity"

    @concurrent static func read(_ journal: any SavedReadJournal, _ account: ChatCacheKey.Account) async -> CloudMeResponse? {
        guard let read = try? await journal.savedRead(name, in: .account, of: account),
              let me = try? JSONDecoder().decode(CloudMeResponse.self, from: read.value),
              me.user.id == account.accountID else { return nil }
        return me
    }

    @concurrent static func save(_ me: CloudMeResponse, _ journal: any SavedReadJournal, _ account: ChatCacheKey.Account,
                                 at date: Date) async {
        guard me.user.id == account.accountID, let value = try? JSONEncoder().encode(me) else { return }
        try? await journal.save([SavedReadChange(name, in: .account, value: value)], of: account, at: date)
    }
}

/// An organization's saved copy: the newest workspaces of each of Home's lists, each workspace as last opened, and its
/// sessions, kept for the next launch. A list, workspace or session list with nothing to show yet opens on it while
/// the server can't be reached (Home board, Offline; Access board, Opening the app). The account's store fences it
/// like the chats: an organization or workspace whose access ended has none, and no late save can put it back.
nonisolated struct SavedCopy: Sendable {
    let journal: any SavedReadJournal
    let owner: OrganizationKey

    private struct List: Codable {
        let ids: [String]
    }

    /// The latest workspace document, shared by Home and the workspace itself.
    private static let row = "row"
    /// What the workspace's own read answered.
    private static let detail = "detail"
    private static let sessions = "sessions"
    private static let unread = "unread"
    private static let drafts = "drafts"
    private static let icons = "icons"

    private static func list(_ filter: ListFilter) -> String {
        "list." + filter.archived.rawValue + (filter.mine ? ".mine" : "")
    }

    private var organization: SavedReadScope { .organization(owner.organizationID) }

    private func workspace(_ id: String) -> SavedReadScope {
        .workspace(organizationID: owner.organizationID, workspaceID: id)
    }

    private func mine(_ row: CloudWorkspaceDocument) -> Bool {
        row.organizationId.lowercased() == owner.organizationID.lowercased()
    }

    /// A list as last saved, with the rows still saved: a workspace whose access ended since has none.
    @concurrent func page(_ filter: ListFilter) async -> (page: WorkspacePage, rows: [CloudWorkspaceDocument])? {
        guard let read = try? await journal.savedRead(Self.list(filter), in: organization, of: owner.account),
              let list = try? JSONDecoder().decode(List.self, from: read.value),
              let saved = try? await journal.savedReads(Self.row, inWorkspacesOf: owner.organizationID, of: owner.account)
        else { return nil }
        let decoder = JSONDecoder()
        let rows = list.ids.compactMap { id in
            saved[id.lowercased()].flatMap { try? decoder.decode(CloudWorkspaceDocument.self, from: $0.value) }
        }.filter(mine)
        return (WorkspacePage(ids: rows.map(\.id), confirmedAt: read.savedAt), rows)
    }

    /// A hint updates just the shared row. Only a list read replaces the list's membership and date.
    @concurrent func save(_ rows: [CloudWorkspaceDocument], at date: Date, filter: ListFilter? = nil) async {
        let encoder = JSONEncoder()
        var changes: [SavedReadChange] = []
        if let filter {
            guard let list = try? encoder.encode(List(ids: rows.map(\.id))) else { return }
            changes.append(SavedReadChange(Self.list(filter), in: organization, value: list))
        }
        for row in rows where mine(row) {
            guard let value = try? encoder.encode(row) else { continue }
            changes.append(SavedReadChange(Self.row, in: workspace(row.id), value: value))
        }
        try? await journal.save(changes, of: owner.account, at: date)
    }

    @concurrent func detail(_ id: String) async -> WorkspaceDetail? {
        guard let read = try? await journal.savedRead(Self.detail, in: workspace(id), of: owner.account),
              let detail = try? JSONDecoder().decode(WorkspaceDetail.self, from: read.value) else { return nil }
        // Only a workspace opened before can reopen offline. Keep any explicit refusal.
        guard case .available(let opened) = detail else { return detail }
        guard opened.id.lowercased() == id.lowercased(), mine(opened) else { return nil }
        // Older versions wrote the detail without also updating the shared row.
        guard let latest = try? await journal.savedRead(Self.row, in: workspace(id), of: owner.account),
              latest.savedAt >= read.savedAt else { return detail }
        guard let row = try? JSONDecoder().decode(CloudWorkspaceDocument.self, from: latest.value),
              row.id.lowercased() == id.lowercased(), mine(row) else { return nil }
        return .available(row)
    }

    @concurrent func save(_ detail: WorkspaceDetail, of id: String, at date: Date) async {
        let encoder = JSONEncoder()
        guard let value = try? encoder.encode(detail) else { return }
        var changes = [SavedReadChange(Self.detail, in: workspace(id), value: value)]
        if case .available(let row) = detail {
            guard row.id.lowercased() == id.lowercased(), mine(row), let document = try? encoder.encode(row) else { return }
            changes.append(SavedReadChange(Self.row, in: workspace(id), value: document))
        }
        try? await journal.save(changes, of: owner.account, at: date)
    }

    /// Erases a list's saved copy: the server answered it with a refusal, so no later launch opens on it.
    @concurrent func erase(_ filter: ListFilter, at date: Date) async {
        try? await journal.save([SavedReadChange(Self.list(filter), in: organization, value: nil)], of: owner.account, at: date)
    }

    @concurrent func startNotice(_ id: String) async throws -> StartNotice? {
        guard let read = try await journal.savedRead("workspaceStart.v1", in: workspace(id), of: owner.account) else { return nil }
        return try JSONDecoder().decode(StartNotice.self, from: read.value)
    }

    /// The workspaces with a finish nobody has seen on this phone, and the chats at work when last heard of.
    @concurrent func unread() async throws -> WorkspaceUnread? {
        guard let read = try await journal.savedRead(Self.unread, in: organization, of: owner.account) else { return nil }
        return try? JSONDecoder().decode(WorkspaceUnread.self, from: read.value)
    }

    @concurrent func save(_ unread: WorkspaceUnread, at date: Date) async {
        guard let value = try? JSONEncoder().encode(unread) else { return }
        try? await journal.save([SavedReadChange(Self.unread, in: organization, value: value)], of: owner.account, at: date)
    }

    @concurrent func icons() async -> SavedRepositoryIcons? {
        guard let read = try? await journal.savedRead(Self.icons, in: organization, of: owner.account) else { return nil }
        return try? JSONDecoder().decode(SavedRepositoryIcons.self, from: read.value)
    }

    @concurrent func save(_ icons: SavedRepositoryIcons, at date: Date) async {
        guard let value = try? JSONEncoder().encode(icons) else { return }
        try? await journal.save([SavedReadChange(Self.icons, in: organization, value: value)], of: owner.account, at: date)
    }

    /// The attempts the phone restarted, keyed by repository within this workspace.
    @concurrent func setupRetries(in id: String) async -> [String: Int] {
        guard let read = try? await journal.savedRead("setupRetries", in: workspace(id), of: owner.account) else { return [:] }
        return (try? JSONDecoder().decode([String: Int].self, from: read.value)) ?? [:]
    }

    @concurrent func save(setupRetries: [String: Int], in id: String) async {
        guard let data = try? JSONEncoder().encode(setupRetries) else { return }
        let change = SavedReadChange("setupRetries", in: workspace(id), value: data)
        try? await journal.save([change], of: owner.account, at: .now)
    }

    /// The words not sent yet, by lowercase workspace id and chat.
    @concurrent func drafts() async throws -> [String: [String: String]] {
        try await journal.savedReads(Self.drafts, inWorkspacesOf: owner.organizationID, of: owner.account)
            .compactMapValues { try? JSONDecoder().decode([String: String].self, from: $0.value) }
    }

    @concurrent func save(drafts: [String: String], of id: String, at date: Date) async {
        let value = drafts.isEmpty ? nil : try? JSONEncoder().encode(drafts)
        try? await journal.save([SavedReadChange(Self.drafts, in: workspace(id), value: value)], of: owner.account, at: date)
    }

    /// Erases a workspace's own saved read, which the server answered with a refusal, and with it the row and
    /// sessions asked for: those a read of this launch saved again stay.
    @concurrent func erase(workspace id: String, row: Bool, sessions: Bool, at date: Date) async {
        let names = [Self.detail] + (row ? [Self.row] : []) + (sessions ? [Self.sessions] : [])
        try? await journal.save(names.map { SavedReadChange($0, in: workspace(id), value: nil) }, of: owner.account, at: date)
    }

    /// Erases a workspace's saved sessions: the server answered them with a refusal.
    @concurrent func eraseSessions(of id: String, at date: Date) async {
        try? await journal.save([SavedReadChange(Self.sessions, in: workspace(id), value: nil)], of: owner.account, at: date)
    }

    /// An empty list cannot open a chat, but its deletions still apply to saved sends.
    @concurrent func savedList(_ id: String) async throws -> CloudChatListResult? {
        guard let read = try await journal.savedRead(Self.sessions, in: workspace(id), of: owner.account) else { return nil }
        return try JSONDecoder().decode(CloudChatListResult.self, from: read.value)
    }

    @concurrent func sessions(_ id: String) async -> CloudChatListResult? {
        // Only a fresh empty list can start a chat. A contradictory saved list cannot establish which chats survived.
        guard let list = try? await savedList(id),
              !list.chats.isEmpty, Set(list.chatDeletions).isDisjoint(with: list.chats.map(\.id)) else { return nil }
        return list
    }

    @concurrent func save(_ sessions: CloudChatListResult, of id: String, at date: Date) async {
        guard let value = try? JSONEncoder().encode(sessions) else { return }
        try? await journal.save([SavedReadChange(Self.sessions, in: workspace(id), value: value)], of: owner.account, at: date)
    }
}

/// Saves run one at a time in the order they were asked for, so an older read never lands over a newer one.
@MainActor final class SerialSaves {
    private var last: Task<Void, Never>?

    func enqueue(_ save: @escaping @Sendable () async -> Void) {
        let previous = last
        last = Task {
            await previous?.value
            await save()
        }
    }

    /// Finishes once every save asked for so far is done.
    func settled() async { await last?.value }
}

/// The server couldn't be reached, answered only for now, or refuses this version: a read with nothing to show yet opens
/// on the saved copy.
nonisolated func showsSavedCopy(_ error: any Error) -> Bool {
    switch error {
    case CloudReadFailure.transient, CloudReadFailure.maintenance, AuthFailure.upgradeRequired: true
    default: NativeAccount.unreachable(error)
    }
}

/// The server answered the read itself and gave nothing: a saved copy shown for it no longer stands. Only an answer
/// about what was read counts. A read cut short or out of reach, a sign-in that failed (a 401 included), or a reply
/// this phone couldn't read says nothing about it.
nonisolated func endsSavedCopy(_ error: any Error) -> Bool {
    switch error {
    case let refusal as CloudRefusal: (400..<500).contains(refusal.status) && refusal.status != 401
    case let error as AuthHTTPError: (400..<500).contains(error.status) && error.status != 401 && !error.isTransient
    case CloudReadFailure.unavailable, ShellError.mismatchedOwner: true
    default: false
    }
}
