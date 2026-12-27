import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import ZerosCore

struct RepositoryPullRequestsTests {
    private let api = URL(string: "https://api.example.com")!
    private let id = "11111111-1111-4111-8111-111111111111"

    @Test func theRequestsAreTheMacs() throws {
        let open = try RepositoryPullRequests.openRequest(api: api, organizationID: id, repository: "acme/web.app")
        #expect(open.url?.absoluteString == "https://api.example.com/v1/cloud-v2/organizations/\(id)"
            + "/github/repositories/acme/web.app/pulls?state=open")
        #expect(open.httpMethod == "GET" && open.value(forHTTPHeaderField: "X-Zeros-Team-Sharing") == "1")

        let branch = try RepositoryPullRequests.branchRequest(api: api, workspaceID: id)
        #expect(branch.url?.absoluteString == "https://api.example.com/v1/cloud-v2/workspaces/\(id)/github")
        #expect(branch.httpMethod == "POST" && branch.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(try body(branch) == .object(["op": .string("gh.prList"), "params": .object(["state": .string("all")])]))
        let second = try RepositoryPullRequests.branchRequest(api: api, workspaceID: id, repository: "acme/docs")
        #expect(try body(second)["repository"] == .string("acme/docs"))
    }

    private func body(_ request: URLRequest) throws -> CloudJSONValue {
        try JSONDecoder().decode(CloudJSONValue.self, from: #require(request.httpBody))
    }

    @Test(arguments: ["acme", "acme/web/x", "acme/..%2f", "acme/..", "./web", "../x y", ""])
    func aNameThatIsNoRepositoryIsNeverAsked(_ name: String) {
        #expect(throws: URLError.self) {
            try RepositoryPullRequests.openRequest(api: api, organizationID: id, repository: name)
        }
    }

    @Test func anIdThatIsNoIdIsNeverAsked() {
        #expect(throws: URLError.self) { try RepositoryPullRequests.branchRequest(api: api, workspaceID: "../me") }
        #expect(throws: URLError.self) {
            try RepositoryPullRequests.openRequest(api: api, organizationID: "me", repository: "acme/web")
        }
    }

    @Test func bothAnswersBecomeOneListWithTheNewestLast() throws {
        let open = try RepositoryPullRequests.open(Data(#"""
        {"pullRequests":[
          {"number":31,"title":"Add dark mode","url":"https://github.com/a/b/pull/31","isDraft":false,
           "headBranch":"dark","baseBranch":"main","headRepository":"a/b"},
          {"number":28,"title":"Fix login","url":"https://github.com/a/b/pull/28","isDraft":true,
           "headBranch":"login","baseBranch":"main","headRepository":null},
          {"title":"no number"}]}
        """#.utf8))
        #expect(open.map(\.number) == [31, 28] && open.map(\.state.word) == ["Open", "Draft"])
        let branch = try RepositoryPullRequests.branch(Data(#"""
        {"authority":{"repository":"a/b"},"authorityCurrent":true,"result":[
          {"number":31,"title":"Add dark mode again","state":"merged","headBranch":"dark"},
          {"number":7,"title":"Old","state":"closed"},{"number":9,"title":"Ready","state":"ready"},
          {"number":10,"title":"D","state":"draft"},{"number":11,"title":"?","state":"newer"}]}
        """#.utf8))
        #expect(branch.map(\.state) == [.merged, .closed, .open, .draft])

        let all = RepositoryPullRequests.merged(open: open, branch: branch)
        #expect(all.map(\.number) == [7, 9, 10, 28, 31])
        #expect(all.last == RepositoryPullRequest(number: 31, title: "Add dark mode again", state: .merged,
                                                  headBranch: "dark"))
        #expect(all.last?.state.word == "Merged" && all.first?.state.word == "Closed")
        #expect(all.last?.pill.sent == "#31")
    }

    @Test func anAnswerWithoutAListIsAFailure() {
        #expect(throws: UnreadableList.self) { try RepositoryPullRequests.open(Data("{}".utf8)) }
        #expect(throws: UnreadableList.self) { try RepositoryPullRequests.branch(Data(#"{"result":null}"#.utf8)) }
        #expect(throws: DecodingError.self) { try RepositoryPullRequests.open(Data("<html>".utf8)) }
    }

    @Test func searchLooksAtTheStartOfTheNumberAndAnywhereInTheTitle() {
        let all = (1...30).map { RepositoryPullRequest(number: $0, title: "Change \($0) of Login", state: .open) }
        #expect(RepositoryPullRequests.search(all, "").map(\.number) == Array(21...30))
        #expect(RepositoryPullRequests.search(all, " LOGIN ").map(\.number) == Array(21...30))
        #expect(RepositoryPullRequests.search(all, "change 3").map(\.number) == [3, 30])
        #expect(RepositoryPullRequests.search(all, "3").map(\.number) == [3, 13, 23, 30])
        #expect(RepositoryPullRequests.search(all, "nothing").isEmpty)
    }
}
