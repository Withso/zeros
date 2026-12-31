#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    private static let pullCase: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-fixture-pull") else { return nil }
        return arguments.dropFirst(index + 1).first
    }()

    private static let head: CloudJSONValue = "1111111111111111111111111111111111111111"

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        let scripts: [(ChatCacheKey.Workspace, CloudGithubCall) throws -> CloudJSONValue?] = [pullAnswer, reviewAnswer]
        for script in scripts {
            guard let result = try script(key, call) else { continue }
            let reply: CloudJSONValue = ["authority": ["repositoryId": "1", "repository": "example/project", "branch": "zeros/shared",
                                                       "baseBranch": "main", "contextRevision": "1", "connectionGeneration": "1"],
                                         "result": result]
            return try JSONDecoder().decode(CloudGithubReply<Answer>.self, from: JSONEncoder().encode(reply))
        }
        throw ShellError.missingFixture
    }

    private func pullAnswer(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) -> CloudJSONValue? {
        guard let scenario = Self.pullCase, key.workspaceID == Self.writableID else { return nil }
        switch call.op {
        case .get, .sync:
            if scenario == "review" {
                return ["number": 12, "state": "ready", "baseBranch": "main", "headSha": Self.head,
                        "baseSha": "2222222222222222222222222222222222222222", "title": "Update the list",
                        "url": "https://example.invalid/project/pull/12", "additions": 180, "deletions": 3,
                        "mergeableState": "blocked", "reviewDecision": "REVIEW_REQUIRED", "isMergeable": true]
            }
            let merged = scenario == "later"
            return ["number": 12, "state": merged ? "merged" : scenario == "draft" ? "draft" : "ready", "baseBranch": "main", "headSha": Self.head,
                      "additions": 180, "deletions": 3,
                      "baseSha": "2222222222222222222222222222222222222222", "title": "Update the list",
                      "url": "https://example.invalid/project/pull/12", "canMerge": true, "allowedMergeMethods": ["squash"],
                      "mergeableState": merged ? "unknown" : scenario == "conflicts" ? "dirty" : "unstable",
                      "isMergeable": .bool(scenario != "conflicts")]
        case .checks:
            if scenario == "review" { return ["checks": [], "total": 0, "failed": 0, "pending": 0] }
            var check: [String: CloudJSONValue] = ["name": "Tests", "conclusion": "failure", "status": "completed"]
            if scenario != "unknown" { check["required"] = .bool(scenario == "required") }
            var result: [String: CloudJSONValue] = ["checks": [.object(check)], "total": 1, "failed": 1, "pending": 0, "passed": 0]
            if scenario == "partial" { result["partial"] = ["refused": ["statuses"], "unseen": []] }
            return .object(result)
        case .merge, .reviews, .inlineReview: return nil
        }
    }

    static func pullBridge() -> SessionSampleBridge? {
        guard pullCase != nil else { return nil }
        return SessionSampleBridge(SessionSample(answers: [
            "git.changeCounts": ["all": 1, "uncommitted": 0, "staged": 0, "unstaged": 0],
            "git.status": ["untracked": [], "staged": [], "unstaged": [], "conflicted": []],
            "git.diff": ["hunks": [], "summary": true, "files": [["path": "List.swift", "status": "modified"]]],
            "git.log": ["commits": [["sha": "3333333333333333333333333333333333333333", "parents": [head]]]],
        ]))
    }
}
#endif
