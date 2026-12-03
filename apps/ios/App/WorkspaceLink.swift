import Foundation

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
