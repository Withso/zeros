import Foundation
import Observation
import ZerosCore

struct WorkspaceLink: Equatable {
    let organizationID: String
    let workspaceID: String

    init?(url: URL, scheme: String?) {
        guard let scheme, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == scheme, parts.host == "workspace", parts.user == nil,
              parts.password == nil, parts.port == nil, parts.query == nil, parts.fragment == nil else { return nil }
        let ids = parts.percentEncodedPath.components(separatedBy: "/")
        guard ids.count == 3, ids[0].isEmpty, let org = UUID(uuidString: ids[1]),
              let workspace = UUID(uuidString: ids[2]) else { return nil }
        organizationID = org.uuidString.lowercased()
        workspaceID = workspace.uuidString.lowercased()
    }
}

enum SessionEntry: Equatable {
    case link(CreateLink)
    case heading(repository: String, projectID: String?)

    var repository: String {
        switch self {
        case .link(let link): link.repository
        case .heading(let name, _): name
        }
    }

    var lookupName: String {
        let name = repository.lowercased()
        if case .link = self, name.hasSuffix(".git") { return String(name.dropLast(4)) }
        return name
    }

    func project(in rows: [CloudProject]) -> CloudProject? {
        if case .heading(_, let id?) = self {
            return rows.first { project in
                project.id == id && project.repositories.contains { $0.repository.lowercased() == lookupName }
            }
        }
        let matches = rows.filter {
            $0.repositories.count == 1 && $0.repositories.first?.repository.lowercased() == lookupName
        }
        return matches.first { $0.level == "organization" } ?? matches.first
    }
}

enum AppDestination: Equatable {
    case home
    case workspace(WorkspaceLink)
    case create(CreateLink)
    case shortcut(OrganizationKey, workspace: String?)

    init?(_ url: URL, bundle: String?) {
        if let workspace = WorkspaceLink(url: url, scheme: bundle) {
            self = .workspace(workspace)
            return
        }
        guard let bundle, let channel = AppChannel(rawValue: bundle),
              url.scheme?.lowercased() == channel.createScheme else { return nil }
        self = CreateLink(url, channel: channel).map(Self.create) ?? .home
    }
}

/// A cold delivery waits only through restoration of the current sign-in.
@MainActor @Observable final class AppEntries {
    enum Action: Equatable {
        case home, newSession(SessionEntry?), workspace(ChatCacheKey.Workspace)
    }

    private var destination: AppDestination?
    private var generation: UUID?
    private(set) var delivery = UUID()

    func receive(_ destination: AppDestination, in session: SessionStore) {
        self.destination = destination
        generation = session.scope?.generation
        prepare(in: session)
        guard self.destination != nil else { return }
        // An older project lookup may finish before SwiftUI observes this delivery.
        session.scope?.newWorkspace.projects.leaveEntry()
        delivery = UUID()
    }

    func initialOrganization(for account: ChatCacheKey.Account) -> String? {
        guard generation == nil else { return nil }
        switch destination {
        case .shortcut(let key, _) where key.account == account: return key.organizationID
        case .workspace(let link): return link.organizationID
        default: return nil
        }
    }

    func prepare(in session: SessionStore) {
        guard let destination, session.place != .opening else { return }
        if case .workspace(let link) = destination, case .removed = session.place, generation == nil {
            session.select(link.organizationID)
        }
        guard session.place == .home, let scope = session.scope,
              generation == nil || generation == scope.generation else { discard(); return }
        let organization: String
        switch destination {
        case .home, .create: organization = scope.key.organizationID
        case .workspace(let link): organization = link.organizationID
        case .shortcut(let owner, _):
            guard owner.account == scope.key.account, generation == nil || owner == scope.key else { discard(); return }
            organization = owner.organizationID
        }
        guard session.organizations.contains(where: { $0.id == organization }) else { discard(); return }
        session.select(organization)
        generation = session.scope?.generation
    }

    func take(in session: SessionStore, scope: OrganizationStores) -> Action? {
        guard session.scope === scope else { return nil }
        prepare(in: session)
        guard session.scope === scope, let destination, generation == scope.generation else { return nil }
        // A saved membership can open its workspace offline. Consume the navigation now so that
        // reconnecting cannot replace a screen the user chose in the meantime.
        if session.native?.unverified == true {
            switch destination {
            case .home, .workspace: break
            case .create, .shortcut: return nil
            }
        }
        defer { discard() }
        switch destination {
        case .home: return .home
        case .create(let link): return .newSession(.link(link))
        case .workspace(let link): return .workspace(scope.key.workspace(link.workspaceID))
        case .shortcut(let owner, let id):
            guard owner == scope.key else { return nil }
            guard let id else { return .newSession(nil) }
            let key = owner.workspace(id)
            guard scope.authorizes(.workspace(key)), scope.workspaces.document(key)?.archivedAt == nil else { return nil }
            return .workspace(key)
        }
    }

    func verified() {
        if destination != nil { delivery = UUID() }
    }

    func discard() {
        destination = nil
        generation = nil
    }
}
