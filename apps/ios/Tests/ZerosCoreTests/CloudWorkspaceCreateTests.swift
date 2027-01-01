import Foundation
import Testing
@testable import ZerosCore

struct CloudWorkspaceCreateTests {
    private let org = "22222222-2222-4222-8222-222222222222"

    @Test func aRequestNamesOnlyWhatWasPicked() throws {
        let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            CloudWorkspaceCreateRequest(organizationId: org, repository: "acme/app"))) as? NSDictionary
        #expect(plain == ["organizationId": org, "repository": "acme/app"] as NSDictionary)
        let based = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            CloudWorkspaceCreateRequest(organizationId: org, repository: "acme/app", baseBranch: "release/1.2"))) as? NSDictionary
        #expect(based == ["organizationId": org, "repository": "acme/app", "baseBranch": "release/1.2"] as NSDictionary)
    }

    @Test(arguments: [
        ("acme/app", nil, true), ("acme/app", "main", true), ("acme/app", "feature/x-1.2", true),
        ("acme", nil, false), ("acme/app/extra", nil, false), ("acme/app", "refs/heads/main", false),
        ("acme/app", "-main", false), ("acme/app", "a..b", false), ("acme/app", "a//b", false),
        ("acme/app", "main.lock", false), ("acme/app", "has space", false), ("acme/app", "", false),
    ] as [(String, String?, Bool)])
    func onlyWhatTheServerAcceptsIsSent(repository: String, branch: String?, valid: Bool) {
        #expect(CloudWorkspaceCreateRequest(organizationId: org, repository: repository, baseBranch: branch).isValid == valid)
    }

    @Test func aRetryReusesItsKeyAndAChangedRequestGetsANewOne() {
        var intent = CloudCreateIntent()
        var issued = 0
        let fresh = { () -> String in issued += 1; return "key-\(issued)" }
        let request = CloudWorkspaceCreateRequest(organizationId: org, repository: "acme/app")
        let first = intent.key(for: request, fresh: fresh)
        let retried = intent.key(for: request, fresh: fresh)
        #expect(first == "key-1" && retried == first)
        let changed = intent.key(for: CloudWorkspaceCreateRequest(organizationId: org, repository: "acme/app", baseBranch: "dev"),
                                 fresh: fresh)
        #expect(changed == "key-2")
        intent.finish()
        let again = intent.key(for: request, fresh: fresh)
        #expect(again == "key-3")
    }

    @Test func aReplyAndABranchListDecode() throws {
        let branches = try JSONDecoder().decode(CloudSourceBranches.self, from: Data("""
            {"branches":[{"name":"main","isDefault":true},{"name":"dev","isDefault":false,"extra":1}]}
            """.utf8))
        #expect(branches.branches == [.init(name: "main", isDefault: true), .init(name: "dev", isDefault: false)])
    }

    @Test func anUnfinishedCreateIsSavedWithItsRequestAndKey() throws {
        var intent = CloudCreateIntent()
        let request = CloudWorkspaceCreateRequest(organizationId: "22222222-2222-4222-8222-222222222222",
                                                  repository: "example/notes", baseBranch: "trunk")
        let key = intent.key(for: request) { "k1" }
        var restored = try JSONDecoder().decode(CloudCreateIntent.self, from: JSONEncoder().encode(intent))
        #expect(restored == intent)
        #expect(restored.key(for: request) { "k2" } == key)
        restored.finish()
        #expect(try JSONDecoder().decode(CloudCreateIntent.self, from: JSONEncoder().encode(restored)).key == nil)
    }

    @Test func createJournalPinsTheWholeRequestBody() throws {
        let request = CloudWorkspaceCreateRequest(organizationId: org, projectId: org, repositories: [
            .init(repository: "example/b", baseBranch: "next"), .init(repository: "example/a", baseBranch: "dev")
        ])
        var intent = CloudCreateIntent()
        _ = intent.key(for: request) { "original" }
        let saved = try JSONEncoder().encode(intent)
        let record = try #require(try JSONSerialization.jsonObject(with: saved) as? [String: Any])
        let bytes = try #require((record["body"] as? String).flatMap { Data(base64Encoded: $0) })
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let expected = try encoder.encode(request)
        #expect(bytes == expected)
        let body = try #require(try JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        #expect(body["repository"] == nil && body["sourceBranch"] == nil)
        #expect((body["repositories"] as? [[String: String]])?.map { $0["repository"] } == ["example/b", "example/a"])
    }

    @Test func createReplyRetainsOnlyTheServerCountForTheChat() throws {
        let data = Data("""
        {"workspace":{"id":"w","organizationId":"o","name":"example","repository":"example/app","branch":"demo",
        "baseBranch":"main","state":"creating","createdAt":"now","updatedAt":"now","placement":"cloud","version":2,
        "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,"agents":[]}},
        "unreadableSubmoduleCount":2,"submoduleNotice":"Skipped other entries."}
        """.utf8)
        let reply = try JSONDecoder().decode(CloudWorkspaceCreateReply.self, from: data)
        let roundTrip = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as? [String: Any]
        #expect(roundTrip?["unreadableSubmoduleCount"] as? Int == 2)
    }
}
