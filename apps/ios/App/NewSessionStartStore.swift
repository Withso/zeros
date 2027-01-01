import Foundation
import Observation
import ZerosCore

@MainActor @Observable
final class NewSessionStartStore {
    @MainActor struct Lists {
        var denied = false
        let branches = Resource<NewSessionStart.Branches>()
        let pulls = Resource<NewSessionStart.Pulls>()

        func invalidate() {
            branches.invalidate()
            pulls.invalidate()
        }
    }

    private let owner: OrganizationKey
    private let transport: any ShellTransport
    private var lists: [NewSessionStart.Scope: Lists] = [:]
    @ObservationIgnored private var recent: [NewSessionStart.Scope] = []
    private var valid = true

    init(owner: OrganizationKey, transport: any ShellTransport) {
        self.owner = owner
        self.transport = transport
    }

    subscript(key: NewSessionStart.Scope) -> Lists? { lists[key] }

    func load(_ key: NewSessionStart.Scope, pulls: Bool) async {
        guard valid, !Task.isCancelled, owner.organizationID == key.organizationID, key.accepts(nil) else { return }
        recent.removeAll { $0 == key }
        recent.append(key)
        if recent.count > 32 { lists.removeValue(forKey: recent.removeFirst())?.invalidate() }
        let entry = lists[key] ?? Lists()
        if lists[key] == nil { lists[key] = entry }
        defer {
            let restored = pulls ? entry.pulls.value != nil : entry.branches.value != nil
            if entry.denied, restored, lists[key]?.branches === entry.branches {
                lists[key]?.denied = false
            }
        }
        if pulls {
            await entry.pulls.load { [transport, owner] in
                let request = try RepositoryPullRequests.openRequest(api: transport.api, organizationID: key.organizationID,
                                                                     repository: key.repository)
                let data: Data
                do { data = try await transport.pullRequests(request, owner.account) }
                catch { self.checkAccess(error, key: key, entry: entry); throw error }
                return try RepositoryPullRequests.starts(data, in: key)
            }
        } else {
            await entry.branches.load { [transport, owner] in
                do { return try await NewSessionStart.Branches(transport.branches(owner, repository: key.repository)) }
                catch { self.checkAccess(error, key: key, entry: entry); throw error }
            }
        }
    }

    enum Confirmation { case confirmed, absent, unavailable }

    /// The create endpoint verifies a branch, never a pull number. The same POST can
    /// still create on retry, so the frozen choice needs a new read on every attempt.
    func confirmation(_ request: CloudWorkspaceCreateRequest, starts: [NewSessionStartSelection]) async -> Confirmation {
        guard let head = request.sourceBranch else { return .confirmed }
        guard starts.count == 1, let item = starts.first, let number = item.start.pullNumber,
              item.scope.organizationID == owner.organizationID, item.scope.repository == request.repository,
              request.projectId == nil || request.projectId == item.scope.projectID else { return .unavailable }
        if let id = request.projectId {
            guard let reader = transport as? any ProjectReads,
                  let directory = try? await reader.projects(owner), directory.valid(for: owner.organizationID),
                  let project = directory.projects.first(where: { $0.id == id }), project.repositories.count == 1,
                  let only = project.repositories.first, project.startScope(only) == item.scope else { return .unavailable }
        }
        await lists[item.scope]?.pulls.waitForLoad()
        await load(item.scope, pulls: true)
        guard valid, !Task.isCancelled, let read = lists[item.scope]?.pulls, !read.missed,
              let pulls = read.value else { return .unavailable }
        guard let plan = item.start.plan(in: item.scope, allowPullRequests: true, pulls: pulls) else {
            return pulls.confirmsAbsence(of: number) ? .absent : .unavailable
        }
        return plan.sourceBranch == head && plan.baseBranch == request.baseBranch ? .confirmed : .unavailable
    }

    private func checkAccess(_ error: Error, key: NewSessionStart.Scope, entry: Lists) {
        guard lists[key]?.branches === entry.branches else { return }
        let refusal = error as? CloudRefusal, http = error as? AuthHTTPError
        let status = refusal?.status ?? http?.status ?? 0
        let code = refusal?.code ?? http?.code ?? ""
        if ["github_connection_required", "github_authorization_expired", "github_authorization_changed",
            "github_sso_required"].contains(code) || status == 401 {
            deny(nil)
        } else if status == 403 || status == 404 {
            deny(key.repository)
        }
    }

    func deny(_ repository: String?) {
        for key in Array(lists.keys) where repository == nil || key.repository.lowercased() == repository?.lowercased() {
            lists[key]?.invalidate()
            lists[key] = Lists(denied: true)
        }
    }

    func invalidate() {
        valid = false
        for entry in lists.values { entry.invalidate() }
        lists.removeAll()
        recent.removeAll()
    }
}
