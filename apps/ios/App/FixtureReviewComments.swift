#if DEBUG
import Foundation
import Synchronization
import ZerosCore

extension FixtureTransport {
    static let reviews = ProcessInfo.processInfo.arguments.contains("-fixture-review-comments")

    private static let nested = ProcessInfo.processInfo.arguments.contains("-fixture-review-fences")
    private static let openedAt = Int64(Date().timeIntervalSince1970 * 1000)
    private static let attempts = Mutex(0)
    private static let opens = Mutex(0)

    /// Confirm the first thread's upload only if the visible Markdown and both replies reached the workspace.
    nonisolated static func checkReview(_ data: Data) throws {
        guard let file = String(data: data, encoding: .utf8),
              !file.contains("<!-- note -->"), file.contains("use the shared timing from `Easing`"),
              file.contains("**maintainer**:\n> it is 40 ms slower there, is that fine?"),
              file.hasSuffix("**reviewer**:\n> yes, the Mac has the same\n") else { throw ShellError.missingFixture }
        if nested {
            guard file.contains(">   <!-- list literal -->"), file.contains("> > <!-- quote literal -->"),
                  file.contains("Keep this"), file.contains("Keep that"), file.contains("Keep the next line"),
                  file.contains("<!-- literal until the fence"), !file.contains("hidden") else {
                throw ShellError.missingFixture
            }
        }
    }

    func reviewAnswer(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) throws -> CloudJSONValue? {
        guard Self.reviews, key.workspaceID == Self.writableID, call.repository == nil else { return nil }
        let url = "https://github.com/example/project/pull/12"
        let head = String(repeating: "a", count: 40), base = String(repeating: "b", count: 40)
        if call.op == .sync, ProcessInfo.processInfo.arguments.contains("-fixture-review-retry"),
           Self.attempts.withLock({ $0 += 1; return $0 }) <= 2 { throw URLError(.notConnectedToInternet) }
        func ago(_ minutes: Int64) -> CloudJSONValue { .integer(Self.openedAt - minutes * 60_000) }
        let result: CloudJSONValue
        switch call.op {
        case .sync, .get:
            result = ["number": 12, "state": "ready", "title": "Use the Run stream for working rows", "url": .string(url),
                      "headSha": .string(head), "baseSha": .string(base), "mergeableState": "clean", "additions": 149, "deletions": 105]
        case .checks:
            result = ["total": 3, "failed": 0, "pending": 0, "checks": [
                ["name": "Build", "status": "completed", "conclusion": "success", "startedAt": 1, "completedAt": 360001],
                ["name": "Tests", "status": "completed", "conclusion": "success", "startedAt": 1, "completedAt": 660001],
                ["name": "Secret scan", "status": "completed", "conclusion": "success", "startedAt": 1, "completedAt": 20001],
            ]]
        case .commits:
            result = [["sha": .string(head), "message": "Adjust spacing", "date": ago(120)],
                      ["sha": .string(base), "message": "Check row height", "date": ago(12)]]
        case .reviews:
            let reviewOnly = ProcessInfo.processInfo.arguments.contains("-fixture-threads-unavailable")
            result = [
                ["kind": "comment", "id": 5, "author": "maintainer", "authorAvatarUrl": nil, "state": "commented", "createdAt": ago(40),
                 "body": "Looks good on my phone. The rows no longer jump when the agent stops.", "url": .string(url + "#issuecomment-5")],
                ["kind": "review", "id": 8, "author": "reviewer", "authorAvatarUrl": nil, "state": "approved", "createdAt": ago(35),
                 "body": reviewOnly ? "Keep the timing consistent" : "", "url": .string(url + "#pullrequestreview-8")],
            ]
        case .inlineReview:
            let examples = Self.nested ? """


            - ~~~html
              <!-- list literal -->
              ~~~
            Keep this <!-- list hidden -->

            > ~~~html
            > <!-- quote literal -->

            Keep that <!-- quote hidden -->

            <!--
            ~~~html
            -->
            Keep the next line <!-- hidden -->

            ~~~html
            <!-- literal until the fence
            ~~~
            """ : ""
            if ProcessInfo.processInfo.arguments.contains("-fixture-threads-unavailable") {
                throw CloudRefusal(status: 403, code: "github_connection_required")
            }
            func comment(_ id: Int64, _ author: String, _ body: String) -> CloudJSONValue {
                ["id": .string("C\(id)"), "databaseId": .integer(id), "createdAt": ago(70 - 5 * id), "updatedAt": ago(70 - 5 * id),
                 "author": ["login": .string(author), "avatarUrl": nil, "kind": "human"], "commitSha": .string(head),
                 "body": .string(body), "url": .string(url + "#discussion_r\(id)")]
            }
            func thread(_ id: String, _ file: String, _ line: Int64, _ comments: [CloudJSONValue]) -> CloudJSONValue {
                ["id": .string(id), "path": .string(file), "side": "RIGHT", "line": .integer(line), "originalLine": .integer(line),
                 "startLine": nil, "originalStartLine": nil, "isResolved": .bool(id == "done"), "isOutdated": false,
                 "canResolve": true, "canUnresolve": false, "commentsTruncated": false, "comments": .array(comments)]
            }
            let edited = ProcessInfo.processInfo.arguments.contains("-fixture-review-edit") && Self.opens.withLock { $0 += 1; return $0 } > 1
            result = ["headSha": .string(head), "baseSha": .string(base), "threadsTruncated": false, "annotations": [],
                      "annotationsTruncated": false, "annotationError": nil, "threads": [
                thread("T1", "App/ActivityLead.swift", 42, [
                    comment(1, "reviewer", "<!-- note -->\nuse the shared timing from `Easing`, not a number of its own"),
                    comment(2, "maintainer", "it is 40 ms slower there, is that fine?" + examples),
                    comment(3, "reviewer", edited ? "Changed on GitHub" : "yes, the Mac has the same"),
                ]),
                thread("T2", "App/PuzzleGlyph.swift", 17, [comment(4, "reviewer", "this runs on every frame, can it stay outside the body?")]),
                thread("done", "App/PuzzleGlyph.swift", 21, [comment(5, "maintainer", "Resolved")]),
            ]]
        default: return nil
        }
        return result
    }
}
#endif
