#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    static let pullCase: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-fixture-pull") else { return nil }
        return arguments.dropFirst(index + 1).first
    }()

    private static let pullTime = Int64(Date().timeIntervalSince1970 * 1000)
    private static let head: CloudJSONValue = "1111111111111111111111111111111111111111"

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        let scripts: [(ChatCacheKey.Workspace, CloudGithubCall) throws -> CloudJSONValue?] = [pullAnswer, reviewAnswer]
        for script in scripts {
            guard let result = try script(key, call) else { continue }
            let reply: CloudJSONValue = ["authority": ["repositoryId": "1", "repository": .string(call.repository ?? "example/project"), "branch": "zeros/shared",
                                                       "baseBranch": "main", "contextRevision": "1", "connectionGeneration": "1"],
                                         "result": result]
            return try JSONDecoder().decode(CloudGithubReply<Answer>.self, from: JSONEncoder().encode(reply))
        }
        throw ShellError.missingFixture
    }

    private func pullAnswer(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) -> CloudJSONValue? {
        guard let scenario = Self.pullCase, key.workspaceID == Self.writableID else { return nil }
        if scenario == "files" || scenario == "several" && call.repository == "example/project" { return .null }
        if scenario == "several" && call.repository != "example/web" { return nil }
        func ago(_ minutes: Int64) -> CloudJSONValue { .integer(Self.pullTime - minutes * 60_000) }
        let merged = scenario == "later" || scenario == "merged"
        let draft = (scenario == "draft" || scenario == "draft-conflicts") && !markedReady
        let conflict = scenario == "conflicts" || scenario == "draft-conflicts"
        let clean = ["draft", "ready", "pending", "closed", "merged", "later"].contains(scenario)
        switch call.op {
        case .markReady:
            guard draft, call.expected?.fields["repository"] == "example/project" else { return nil }
            markedReady = true
            return pullAnswer(key, .get(12))
        case .get, .sync:
            if scenario == "review" {
                return ["number": 12, "state": "ready", "baseBranch": "main", "headSha": Self.head,
                        "baseSha": "2222222222222222222222222222222222222222", "title": "Update the list",
                        "url": "https://example.invalid/project/pull/12", "additions": 180, "deletions": 3,
                        "mergeableState": "blocked", "reviewDecision": "REVIEW_REQUIRED", "isMergeable": true]
            }
            let state: CloudJSONValue = merged ? "merged" : draft ? "draft" : scenario == "closed" ? "closed" : "ready"
            let merge: CloudJSONValue = conflict ? "dirty" : clean ? "clean" : "unstable"
            return ["number": 12, "state": state, "baseBranch": "main", "headSha": Self.head,
                    "baseSha": "2222222222222222222222222222222222222222", "title": "Update the list and its loading indicator",
                    "url": .string("https://github.com/\(call.repository ?? "example/project")/pull/12"), "canMerge": true, "allowedMergeMethods": ["squash"],
                    "authorLogin": "example", "authorAvatarUrl": nil, "changedFiles": 4, "additions": 149, "deletions": 105,
                    "body": "## What changes\n\nShow a progress indicator while [List.swift](List.swift) loads.\n\n- Keep the previous rows\n- Support larger text\n\n## Tests\n\nThe [checks](https://github.com/example/project) cover both sizes.",
                    "mergeableState": merge, "isMergeable": .bool(!conflict)]
        case .checks:
            if scenario == "review" { return ["checks": [], "total": 0, "failed": 0, "pending": 0] }
            var check: [String: CloudJSONValue] = ["name": "Tests", "conclusion": clean ? "success" : "failure", "status": "completed",
                                                 "rerunnable": true, "checkRunId": 9, "detailsUrl": "https://github.com/example/project/actions",
                                                 "startedAt": ago(13), "completedAt": ago(2)]
            if scenario != "unknown" { check["required"] = .bool(scenario == "required" || scenario == "several") }
            let pending = scenario == "pending" || scenario == "required"
            let extra: [CloudJSONValue] = [
                ["name": "Preview", "status": "completed", "conclusion": "success", "detailsUrl": "https://example.invalid/preview"],
                ["name": "Build", "status": pending ? "in_progress" : "completed", "conclusion": pending ? nil : "success",
                 "rerunnable": true, "checkRunId": 10, "startedAt": ago(4), "completedAt": pending ? nil : ago(1)],
                ["name": "Lint", "status": "completed", "conclusion": "skipped", "rerunnable": true, "checkRunId": 11],
            ]
            var result: [String: CloudJSONValue] = ["checks": .array([.object(check)] + extra), "total": 4, "failed": clean ? 0 : 1,
                                                    "pending": pending ? 1 : 0]
            if scenario == "partial" { result["partial"] = ["refused": ["statuses"], "unseen": []] }
            return .object(result)
        case .commits: return [["sha": Self.head, "message": "Update the list", "date": ago(15)]]
        case .reviews: return []
        case .inlineReview:
            return ["headSha": Self.head, "baseSha": "2222222222222222222222222222222222222222", "threadsTruncated": false, "threads": []]
        case .log:
            if scenario == "unavailable" { return ["log": nil, "truncated": false] }
            let prefix = "2026-01-01T12:00:00.0000000Z "
            let lines = (1...60).map { prefix + "Test \($0) passed" } + [prefix + "error: Expected 120 ms", prefix + "##[error]Process completed with exit code 1."]
            return ["log": .string(lines.joined(separator: "\n")), "truncated": false]
        case .annotations: return ["reason": "Timing assertion failed"]
        case .merge: return nil
        }
    }

    static func pullBridge() -> SessionSampleBridge? {
        guard pullCase != nil else { return nil }
        return SessionSampleBridge(SessionSample(answers: [
            "git.changeCounts": ["all": 1, "uncommitted": 0, "staged": 0, "unstaged": 0],
            "git.status": ["untracked": [], "staged": [], "unstaged": [], "conflicted": []],
            "git.diff": ["hunks": [], "summary": true, "files": [["path": "List.swift", "status": "modified", "additions": 20, "deletions": 4]]],
            "git.diff example/web": ["hunks": [], "summary": true, "files": [["path": "Web.swift", "status": "modified", "additions": 3, "deletions": 1]]],
            "git.diff example/web Web.swift": ["hunks": [["filePath": "Web.swift", "oldStart": 1, "newStart": 1, "body": "-let web = 1\n+let web = 3"]]],
            "git.diff List.swift": ["hunks": [["filePath": "List.swift", "oldStart": 1, "newStart": 1, "body": "-let rows = 1\n+let rows = 2"]]],
            "git.log": ["commits": pullCase == "later" ? [["sha": "3333333333333333333333333333333333333333", "parents": [head]]] : []],
        ]))
    }
}
#endif
