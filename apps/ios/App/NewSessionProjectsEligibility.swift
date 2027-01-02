import Foundation
import ZerosCore

nonisolated enum ProjectAccess: Codable, Equatable, Sendable {
    case denied(String)
    case expired
    case connect

    init?(_ refusal: CloudRefusal, project: CloudProject, connected: Bool) {
        switch (refusal.status, refusal.code) {
        case (409, "github_authorization_expired"): self = .expired
        case (409, "github_connection_required"): self = connected ? .expired : .connect
        // 403 github_repository_unavailable: the repository is archived or disabled at GitHub.
        case (403, "github_cloud_access_denied"), (403 ... 404, "github_repository_unavailable"), (403, "cloud_source_access_denied"),
             (403, "github_sso_required"):
            guard let name = refusal.repository,
                  let source = project.repositories.first(where: { $0.repository.lowercased() == name.lowercased() }) else { return nil }
            self = .denied(source.repository)
        default: return nil
        }
    }

    func message(for project: CloudProject) -> String {
        switch self {
        case .expired: return String(localized: "Your GitHub connection ended. Connect it again in Zeros on your Mac.")
        case .connect: return String(localized: "Cloud’s GitHub connection can’t reach this repository. Check it in Zeros on your Mac.")
        case .denied(let repository):
            if project.repositories.count > 1 { return String(localized: "No access to \(repository.repositoryName)") }
            return String(localized: "Your GitHub access doesn’t include \(repository.repositoryName).")
        }
    }
}

extension NewSessionProjects {
    var computerMissing: Bool {
        switch legacy {
        case .listing(let listing): listing.repositories == nil
        case .rebuildRequired: true
        default: false
        }
    }

    var blocked: Bool {
        if legacyExpired { return true }
        if let selected, access(selected) != nil { return true }
        if let agents = agents.value, !agents.hasAgent { return true }
        if case .preparing = legacy { return true }
        return computerMissing || rows?.isEmpty == true
    }

    func notice(in organization: CloudOrganizationSummary) -> String? {
        if legacyExpired {
            return String(localized: "Your GitHub connection ended. Connect it again in Zeros on your Mac.")
        }
        if computerMissing {
            if ["owner", "admin"].contains(organization.role) {
                return String(localized: "Build your Cloud Computer first, in Zeros on your Mac.")
            }
            return String(localized: "No Cloud Computer yet. Ask an admin to build it.")
        }
        if case .preparing = legacy { return String(localized: "The Cloud Computer is preparing. Try again in a minute.") }
        if rows?.isEmpty == true { return String(localized: "No project yet. Add one in Zeros on your Mac.") }
        if let selected, let issue = access(selected) { return issue.message(for: selected) }
        if let agents = agents.value, !agents.hasAgent {
            return String(localized: "No agent is set up. Add one in Zeros on your Mac.")
        }
        return nil
    }
}
