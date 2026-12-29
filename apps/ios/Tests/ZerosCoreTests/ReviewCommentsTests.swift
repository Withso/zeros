import Foundation
import Testing
@testable import ZerosCore

struct ReviewCommentsTests {
    @Test(arguments: ["gh.prInlineReview", "gh.prReviews"])
    func commentsCanBeRequestedForTheSelectedRepository(_ name: String) throws {
        let op = try #require(CloudGithubCall.Op(rawValue: name), "The phone has no request for these comments")
        let request = op == .reviews ? CloudGithubCall.reviews(7, repository: "example/api")
            : .inlineReview(7, repository: "example/api")
        let body = try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(request))
        #expect(body == ["op": .string(name), "params": ["prNumber": 7], "repository": "example/api"])
    }

    private func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func threads(_ extra: [String: CloudJSONValue] = [:], text: String = "Use `shared`") throws -> CloudReviewThreads {
        let thread: [String: CloudJSONValue] = [
            "id": "T1", "path": "Design/Activity.swift", "side": "LEFT", "originalStartLine": 40, "line": 42,
            "isResolved": false, "isOutdated": false, "commentsTruncated": true, "comments": [
                ["id": "a", "createdAt": 2, "author": ["login": "check", "kind": "bot"], "body": .string(text),
                 "url": "https://github.com/example/api/pull/7#discussion_r2"],
                ["id": "b", "createdAt": 3, "author": ["login": "Deleted account", "kind": "human"], "body": " yes\n\nhere "],
            ],
        ]
        let reply: CloudJSONValue = ["authority": ["repository": "example/api"], "result": ["headSha": "a", "baseSha": "b", "threadsTruncated": true,
            "threads": [.object(thread.merging(extra) { $1 })]]]
        return try JSONDecoder().decode(CloudGithubReply<CloudReviewThreads>.self, from: JSONEncoder().encode(reply)).result
    }

    @Test func mixedCommentsReadOldestFirstAndSkipEmptyReviews() throws {
        let data: CloudJSONValue = [
            ["id": 1, "kind": "review", "createdAt": 1, "author": "ci[bot]", "body": "Look here"],
            ["id": 1, "kind": "comment", "createdAt": 4, "author": "Deleted account", "body": "Thanks"],
            ["id": 3, "kind": "review", "createdAt": 6, "author": "test", "body": ""],
        ]
        let reviews = try JSONDecoder().decode([CloudReviewEvent].self, from: JSONEncoder().encode(data))
        let rows = ReviewComment.all(try threads(), reviews, reading: trimmed)
        #expect(rows.map(\.id) == ["review:1", "github:T1", "comment:1"])
        #expect(rows[0].file == nil)
        #expect(rows[0].document(repository: "example/api", number: 7, reading: trimmed) == "# GitHub PR example/api#7 review by ci (bot)\n\n\nLook here\n")
        #expect(rows[2].fileName(number: 7) == "pr7-comment-Deleted-account.md")
    }

    @Test func unavailableLinesNeverBorrowAnOriginalLine() throws {
        for extra: [String: CloudJSONValue] in [["isOutdated": true], ["isResolved": true], ["line": nil, "originalLine": 42], ["comments": []]] {
            #expect(ReviewComment.all(try threads(extra), [], reading: trimmed).isEmpty)
        }
    }

    @Test func aLargeReviewKeepsOneRowPerConversation() throws {
        let source = try threads()
        let template = try #require(source.threads.first)
        let author = try #require(template.comments.first?.author)
        let replies = (1...50).map { ReviewComment.Message(id: "reply-\($0)", author: author, body: "Reply", url: nil, createdAt: Double($0)) }
        let rows = (1...100).map { index in
            let body = index == 1 ? String(repeating: "a", count: 60_000) : "Short"
            let first = ReviewComment.Message(id: "comment-\(index)", author: author, body: body, url: nil, createdAt: Double(index))
            return CloudReviewThreads.Thread(id: "T\(index)", path: "File.swift", side: "RIGHT", startLine: nil, originalStartLine: nil,
                                             line: index, isResolved: false, isOutdated: false, commentsTruncated: false, comments: [first] + replies)
        }
        let many = CloudReviewThreads(headSha: "a", baseSha: "b", threadsTruncated: true, threads: rows)
        let comments = ReviewComment.all(many, [], reading: trimmed)
        #expect(comments.count == 100)
        #expect(comments.allSatisfy { $0.replies.count == 50 })
        let document = try #require(comments.first).document(repository: "example/api", number: 7, reading: trimmed)
        #expect(document.contains(String(repeating: "a", count: 60_000)))
        #expect(document.hasSuffix("> Reply\n"))
    }

    @Test func partialThreadStillSendsEveryAvailableWordAndReply() throws {
        let text = "```suggestion\n" + String(repeating: "x", count: 59_900) + "end\n```"
        let snapshot = try threads(text: text)
        let row = try #require(ReviewComment.all(snapshot, [], reading: trimmed).first)
        #expect(snapshot.threadsTruncated && row.commentsTruncated)
        #expect(row.file == "Activity.swift" && row.line == 42)
        #expect(row.fileName(number: 7) == "pr7-Activity.swift-L42.md")
        #expect(row.document(repository: "example/api", number: 7, reading: trimmed) == """
        # GitHub PR example/api#7 thread comment by check (bot)

        File: `Design/Activity.swift:40–42` (removed side)
        Status: unresolved
        Link: https://github.com/example/api/pull/7#discussion_r2

        \(text)

        ## Replies

        **Deleted account**:
        > yes
        >
        > here

        More replies are available on GitHub

        """)
    }
}
