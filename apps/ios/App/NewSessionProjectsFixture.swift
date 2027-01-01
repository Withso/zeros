#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport: ProjectReads {
    static let projectExample = ProcessInfo.processInfo.environment["PROJECTS_EXAMPLE"]

    func projectMembership(after reads: Int) -> [String: Any]? {
        if projectScenario == "member" { return ["role": "member"] }
        if projectScenario == "legacyRestored", reads == 1 {
            return ["workspaceCapabilities": ["cloud": false, "local": true]]
        }
        guard reads > 1 else { return nil }
        switch projectScenario {
        case "free", "hold": return ["seat": projectScenario ?? "free"]
        case "off": return ["workspaceCapabilities": ["cloud": false, "local": true]]
        default: return nil
        }
    }

    func projects(_ owner: OrganizationKey) async throws -> CloudProjectList? {
        guard let example = projectScenario, !["admin", "member", "legacy", "legacyRestored", "legacyExpired", "legacySheet", "legacyOffline"].contains(example) else { return nil }
        projectReads += 1
        if example == "cancelled" { throw CancellationError() }
        if ["stall", "delayedEmpty"].contains(example), let gate = projectGate {
            for await _ in gate { break }
            if example == "delayedEmpty" { return CloudProjectList(projects: []) }
            throw URLError(.notConnectedToInternet)
        }
        if example == "loading" { try await Task.sleep(for: .seconds(3600)) }
        if example == "offline" || (example == "retry" && projectReads == 1) { throw URLError(.notConnectedToInternet) }
        var names = ["Docs", "Mobile", "Design tokens", "Website", "Library", "Playground"]
        if example == "history" { names += ["Payments", "Events", "Animations", "Paper"] }
        let multiple = ["many", "linkedUpload", "denied", "retry", "receipt", "history", "changed", "changedDefault"].contains(example)
        let count = example == "empty" ? 0 : multiple ? names.count : 1
        var rows: [[String: Any]] = []
        for (index, name) in names.prefix(count).enumerated() {
            let repositories = name == "Mobile" ? ["mobile-ios", "mobile-android", "mobile-api"]
                : [name.lowercased().replacingOccurrences(of: " ", with: "-")]
            let entries = repositories.enumerated().map { offset, slug -> [String: Any] in
                let replaced = (example == "changed" && slug == "mobile-api") || (example == "replaced" && slug == "docs")
                let id = replaced ? "202" : String(10 * (index + 1) + offset)
                var row: [String: Any] = ["repository": "example/" + slug, "repositoryId": id,
                                          "defaultBranch": offset == 1 || example == "changedDefault" ? "develop" : "main"]
                if example == "noDefault" { row["defaultBranch"] = NSNull() }
                return row
            }
            rows.append(["id": String(format: "77777777-0000-4000-8000-%012d", index + 1),
                         "organizationId": owner.organizationID, "name": name, "repositories": entries,
                         "level": name == "Playground" ? "personal" : "organization",
                         "readyCopy": example == "building" ? "building" : "ready"])
        }
        return try decode(["projects": rows, "base": ["state": "preparing"]])
    }

    func warm(_ owner: OrganizationKey, projectID: String) async throws {
        projectWarms += 1
        let scenario = projectScenario
        if let gate = projectGate { for await _ in gate { break } }
        if scenario == "offline" { throw URLError(.notConnectedToInternet) }
        if scenario == "denied" || (scenario == "receipt" && !projectAttempts.isEmpty && projectAttempts.count < 3), projectID.hasSuffix("02") {
            throw CloudRefusal(status: 404, code: "github_repository_unavailable", repository: "example/mobile-api")
        }
        if scenario == "github" {
            throw CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/docs")
        }
        if scenario == "expired" { throw CloudRefusal(status: 409, code: "github_authorization_expired") }
    }

    func connections(_ owner: OrganizationKey) throws -> CloudAgentConnections {
        guard let example = projectScenario else { throw ShellError.missingFixture }
        if example == "offline" { throw URLError(.notConnectedToInternet) }
        let agents: [[String: Any]] = [
            ["provider": "claude", "connected": true, "health": ["status": "ready"],
             "models": ["claude-opus-5-5", "claude-sonnet-5-5"]],
            ["provider": "codex", "connected": true, "health": ["status": "ready"], "models": ["gpt-5.5"]]
        ]
        return try decode(["connections": example == "agents" ? [] : example == "disconnected" ? [agents[0]] : agents])
    }

    func scenario(_ value: String, gate: AsyncStream<Void>? = nil) {
        projectScenario = value
        projectGate = gate
    }

    func checkReceipt(_ request: CloudWorkspaceCreateRequest, key: String) throws {
        guard projectScenario == "receipt" else { return }
        projectAttempts.append((request, key))
        if projectAttempts.count <= 2 {
            throw CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: "example/mobile-api")
        }
    }
}
#endif
