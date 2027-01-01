#if DEBUG
import Foundation
import ZerosCore

nonisolated struct NewSessionStartFixture {
    private let flags = Set(ProcessInfo.processInfo.arguments)
    private var attempts = 0

    mutating func branches() throws -> [CloudSourceBranches.Branch] {
        attempts += 1
        if flags.contains("-fixture-start-offline"), attempts <= 2 { throw URLError(.notConnectedToInternet) }
        var names = ["develop", "trunk", "new-loader", "ios-native-menus", "release/2.0", "search-field", "quieter-notices"]
        if flags.contains("-fixture-start-removed") { names.removeAll { $0 == "release/2.0" } }
        if flags.contains("-fixture-start-full") {
            names.removeAll { $0 == "trunk" }
            names += (names.count..<100).map { "topic/\($0)" }
        }
        let rows: [[String: Any]] = names.map { ["name": $0, "isDefault": $0 == "trunk"] }
        let data = try JSONSerialization.data(withJSONObject: ["branches": rows])
        return try JSONDecoder().decode(CloudSourceBranches.self, from: data).branches
    }

    func check(_ request: CloudWorkspaceCreateRequest) throws {
        if (flags.contains("-fixture-start-full") && request.baseBranch == "missing-name")
            || (flags.contains("-fixture-start-removed") && request.baseBranch == "release/2.0") {
            throw CloudRefusal(status: 404, code: "repository_branch_not_found",
                               repository: request.repository, branch: request.baseBranch)
        }
    }

    func pulls(repository: String) throws -> Data {
        func row(_ number: Int, _ title: String, _ head: String, draft: Bool = false) -> [String: Any] {
            let fork = flags.contains("-fixture-start-forks") && number < 209
            return ["number": number, "title": title, "url": "https://github.com/example/project/pull/\(number)",
                    "headRepository": fork ? "elsewhere/project" : repository, "isDraft": draft,
                    "headBranch": head, "baseBranch": number == 214 ? "develop" : "trunk"]
        }
        let rows = [row(214, "Quieter loaders", "new-loader"), row(209, "Search stands still", "search-field"),
                    row(201, "Native menus on iPhone", "ios-native-menus", draft: true),
                    row(198, "One line for empty lists", "shorter")]
        return try JSONSerialization.data(withJSONObject: ["pullRequests": rows])
    }
}

/// The worker and the create receipt are separate. Replaying create still gives the original base.
nonisolated struct StartFixtureCheckout: Sendable {
    let branch: String
    var base: String
    var writes = 0

    var github: [String: Any] { ["repositoryId": "10", "branch": branch, "baseBranch": base] }
}

extension FixtureTransport {
    func startReply(_ frame: CloudJSONValue, in workspace: ChatCacheKey.Workspace) -> CloudJSONValue? {
        guard let fields = frame.objectValue, case .string(let op) = fields["op"],
              let params = fields["params"]?.objectValue,
              params["workspaceId"] == .string(workspace.workspaceID),
              case .string(let name) = params["repository"],
              var checkout = startCheckouts[workspace.workspaceID]?[name] else { return nil }
        switch op {
        case "workspace.get":
            if projectScenario == "changedTarget" {
                checkout.base = "main"
                startCheckouts[workspace.workspaceID]?[name] = checkout
            }
            let head = projectScenario == "changedHead" ? "another" : checkout.branch
            return ["id": .string(workspace.workspaceID), "organizationId": .string(workspace.organizationID),
                    "repoSlug": .string(name), "branch": .string(head), "baseBranch": .string(checkout.base)]
        case "git.repoBranchCatalog" where params["fetch"] == false:
            return ["effectiveBase": .string(checkout.base), "listedRemote": "origin", "remoteExists": true,
                    "branchSource": "remote", "branches": [["name": "trunk", "lastCommitDate": 100]]]
        case "git.changeTarget" where params["rebase"] == false:
            guard case .string(let target) = params["newTarget"] else { return nil }
            checkout.base = target
            checkout.writes += 1
            startCheckouts[workspace.workspaceID]?[name] = checkout
            if projectScenario == "lostTarget", checkout.writes == 1 { return [:] }
            return ["baseBranch": .string(target), "conflicts": []]
        default: return nil
        }
    }
}
#endif
