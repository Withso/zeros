import Foundation

public struct CloudMeResponse: Codable, Sendable {
    public let user: CloudMeUser
    public let workspaceAccess: String
    public let capabilities: CloudMeCapabilities
    public let organizations: [CloudOrganizationSummary]
    public let teams: [CloudOrganizationSummary]
}

public struct CloudMeUser: Codable, Sendable {
    public let id: String
    public let email: String
    public let displayName: String?
    public let avatarUrl: String?
    public let staffRole: String?
}

public struct CloudMeCapabilities: Codable, Sendable {
    public let createOrganization: Bool
    public let pro: Bool
}

public struct CloudOrganizationSummary: Codable, Sendable, Equatable {
    public let id: String
    public let slug: String
    public let name: String
    public let logo: String?
    public let role: String
    public let isPersonal: Bool
    public let defaultTeamId: String?
    public let workspaceCapabilities: CloudOrganizationWorkspaceCapabilities
    public let teamCapabilities: CloudOrganizationTeamCapabilities
    public let seat: String?

    /// Whether you only read cloud workspaces here. As on the Mac, starting one takes a Pro seat that isn't on hold.
    public var viewOnly: Bool { workspaceCapabilities.cloud && (seat == "free" || seat == "hold") }
}

public struct CloudOrganizationWorkspaceCapabilities: Codable, Sendable, Equatable {
    public let local: Bool
    public let cloud: Bool
}

public struct CloudOrganizationTeamCapabilities: Codable, Sendable, Equatable {
    public let multiple: Bool
    public let canCreate: Bool
}
