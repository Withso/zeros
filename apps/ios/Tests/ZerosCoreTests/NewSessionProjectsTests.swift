import Foundation
import Testing
@testable import ZerosCore

struct NewSessionProjectsTests {
    let org = "22222222-2222-4222-8222-222222222222"
    let project = "44444444-4444-4444-8444-444444444444"

    @Test func multiRepositoryReplayCannotFallBackToAPreSwitchCheckout() throws {
        let body: [String: Any] = ["organizationId": org, "projectId": project, "repositories": [
            ["repository": "example/web", "baseBranch": "release"],
            ["repository": "example/api", "baseBranch": "main"]
        ]]
        let data = try JSONSerialization.data(withJSONObject: ["request": body, "key": "original"])
        let intent = try JSONDecoder().decode(CloudCreateIntent.self, from: data)
        let request = try #require(intent.request)
        #expect(intent.key == "original")
        #expect(request.isValid)
        let sent = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? NSDictionary)
        #expect(sent == body as NSDictionary)
        #expect(sent["repository"] == nil)
        #expect(sent["sourceBranch"] == nil)
    }

    @Test func onlyTheRouterMissAllowsAFallback() throws {
        let url = try #require(URL(string: "https://example.invalid/"))
        let body = Data(#"{"error":{"code":"not_found","message":"Not found"}}"#.utf8)
        let router = try #require(HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil))
        let registered = try #require(HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil,
                                                      headerFields: ["Cache-Control": "no-store"]))
        #expect(AuthHTTPError(router, data: body).unregisteredRoute)
        #expect(!AuthHTTPError(registered, data: body).unregisteredRoute)
        #expect(!AuthHTTPError(router, data: Data()).unregisteredRoute)
        let named = Data(#"{"error":{"code":"github_repository_unavailable","details":{"repository":"example/web"}}}"#.utf8)
        let denied = AuthHTTPError(registered, data: named)
        #expect(!denied.unregisteredRoute && denied.repository == "example/web")
    }

    @Test func oldJournalKeepsTheOriginalRequestWithoutProjectFields() throws {
        let data = Data(#"{"key":"old","request":{"organizationId":"\#(org)","repository":"example/app","baseBranch":"release"}}"#.utf8)
        let intent = try JSONDecoder().decode(CloudCreateIntent.self, from: data)
        let result = try JSONSerialization.jsonObject(with: JSONEncoder().encode(intent)) as? NSDictionary
        let original = try JSONSerialization.jsonObject(with: data) as? NSDictionary
        #expect(result == original)
        #expect(intent.request?.isValid == true)
    }

    @Test func singleProjectCarriesItsIdentityAndOnlyAPlainBase() throws {
        let data = Data(#"{"id":"\#(project)","organizationId":"\#(org)","level":"personal","name":"Site","repositories":[{"repositoryId":"42","repository":"example/app","defaultBranch":"main"}]}"#.utf8)
        let row = try JSONDecoder().decode(CloudProject.self, from: data)
        #expect(CloudProjectList(projects: [row]).valid(for: org))
        #expect(!CloudProjectList(projects: [row]).valid(for: project))
        #expect(!CloudProjectList(projects: [row, row]).valid(for: org))
        let request = row.request(bases: ["example/app": "release"])
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? NSDictionary
        #expect(body == ["organizationId": org, "projectId": project, "repository": "example/app", "baseBranch": "release"] as NSDictionary)
    }

    @Test func firstWorkspaceOffersModelsWithoutInventedCapabilities() throws {
        let data = Data(#"{"connections":[{"provider":"claude","connected":true,"health":{"status":"ready"},"models":["claude-opus-5-5"]},{"provider":"cursor","connected":false,"health":{"status":"expired"},"models":["default"]}]}"#.utf8)
        let options = try JSONDecoder().decode(CloudAgentConnections.self, from: data).options
        #expect(options.offeredAgents.map(\.id) == ["claude"])
        let choice = try #require(options.requested(nil, keeping: nil))
        #expect(choice.effort == nil && choice.speed == nil)
        let missing = AgentChoice(agent: "cursor", model: "default", permissionMode: "")
        #expect(options.requested(missing, keeping: nil) == missing)
        #expect(options.missing(agent: missing.agent, model: missing.model) == ChatSendQueue.missingAgent)
    }
}

extension NewSessionProjectsTests {
    @Test func connectionsCannotExpandWorkspaceOptionsOrOfferRuntimeOnlyModels() throws {
        let data = Data(#"""
        {"connections":[
          {"provider":"claude","connected":true,"health":{"status":"ready"},"models":["claude-opus-5-6[1m]","claude-opus-5-5[1m]","claude-sonnet-5-6[1m]"]},
          {"provider":"codex","connected":true,"health":{"status":"ready"},"models":["gpt-6.1-sol","gpt-daybreak-red-latest"]},
          {"provider":"cursor","connected":true,"health":{"status":"ready"},"models":["grok-4.7","gpt-6.1-sol"]}
        ]}
        """#.utf8)
        let connections = try JSONDecoder().decode(CloudAgentConnections.self, from: data)
        #expect(connections.options.offeredAgents.flatMap { $0.models.map(\.id) } == ["claude-opus-5-5[1m]", "gpt-6.1-sol", "grok-4.7"])
        let options = CloudAgentOptions(workspaceId: "example", agents: [
            .init(id: "codex", name: "Codex", available: true, defaultModel: "gpt-6.1-sol",
                  models: [.init(id: "gpt-6.1-sol", label: "GPT-6.1 Sol", effortLevels: ["high"], defaultEffort: "high", supportsFast: true)], usage: nil)
        ], permissionModes: [], defaultPermissionMode: "bypass")
        #expect(connections.options(using: options) == options)
    }
}
