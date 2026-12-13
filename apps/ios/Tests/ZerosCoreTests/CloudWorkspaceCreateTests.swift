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
}
