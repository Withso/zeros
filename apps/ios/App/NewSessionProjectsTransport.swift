import Foundation
import ZerosCore

extension LiveTransport: ProjectReads {
    private func projectsURL(_ owner: OrganizationKey) throws -> URL {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        return api.appending(path: "v1/cloud-v2/organizations").appending(component: owner.organizationID)
            .appending(component: "cloud-projects")
    }

    func projects(_ owner: OrganizationKey) async throws -> CloudProjectList? {
        do {
            let result: CloudProjectList = try await read(.projects, URLRequest(url: projectsURL(owner)), owner.account)
            guard result.valid(for: owner.organizationID) else { throw ShellError.mismatchedOwner }
            return result
        } catch let error as AuthHTTPError where error.unregisteredRoute {
            return nil
        }
    }

    func warm(_ owner: OrganizationKey, projectID: String) async throws {
        guard UUID(uuidString: projectID) != nil else { throw ShellError.mismatchedOwner }
        var request = URLRequest(url: try projectsURL(owner).appending(component: projectID).appending(component: "warm"))
        request.httpMethod = "POST"
        do {
            let reply: ProjectWarmReply = try await read(.warmProject, request, owner.account)
            guard reply.ok else { throw CloudReadFailure.unavailable }
        } catch let error as AuthHTTPError where (400..<500).contains(error.status) {
            throw CloudRefusal(status: error.status, code: error.code ?? "unavailable", repository: error.repository)
        }
    }

    func connections(_ owner: OrganizationKey) async throws -> CloudAgentConnections {
        guard UUID(uuidString: owner.organizationID) != nil else { throw ShellError.mismatchedOwner }
        let url = api.appending(path: "v1/organizations").appending(component: owner.organizationID)
            .appending(component: "agent-connections")
        return try await read(.agentConnections, URLRequest(url: url), owner.account)
    }
}
