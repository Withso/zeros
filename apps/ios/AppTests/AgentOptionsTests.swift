import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct AgentOptionsTests {
    private static let owner = OrganizationKey(account: .init(environment: "fixture", accountID: "11111111-1111-4111-8111-111111111111"),
                                               organizationID: "22222222-2222-4222-8222-222222222222")
    private static let workspace = owner.workspace("44444444-4444-4444-8444-444444444444")

    private static func options(_ agents: String = """
        {"id":"claude","name":"Claude","available":true,"defaultModel":"opus","models":[
          {"id":"opus","label":"Claude Opus 5.5","effortLevels":["low","medium","high"],"defaultEffort":"medium"},
          {"id":"sonnet","label":"Claude Sonnet 5.5","effortLevels":["low","high"]}]},
        {"id":"codex","name":"Codex","available":false,"defaultModel":null,"models":[]}
        """) throws -> CloudAgentOptions {
        try JSONDecoder().decode(CloudAgentOptions.self, from: Data("""
        {"workspaceId":"\(workspace.workspaceID)","agents":[\(agents)],
         "permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],"defaultPermissionMode":"bypass"}
        """.utf8))
    }

    private func chat(_ fields: String) throws -> CloudChatSummary {
        try JSONDecoder().decode(CloudChatSummary.self, from: Data(#"{"id":"chat"\#(fields)}"#.utf8))
    }

    private func store(_ summary: CloudChatSummary?) -> ChatStore {
        ChatStore(key: ChatCacheKey(workspace: Self.workspace, chatID: "chat"), cache: GRDBChatCache.inMemory(),
                  transport: OptionsScript(), metadata: { _ in summary })
    }

    @Test func normalCancelsAnInheritedFastSettingEvenOnAnotherModel() throws {
        let options = try FixtureTransport.fieldOptions(Self.workspace.workspaceID, scenario: "fast")
        for fields in [#","speed":"fast""#, #","fast":true"#] {
            let store = store(try chat(#","agentId":"claude","model":"claude-opus-5-5""# + fields))
            #expect(store.sendOptions(nil)?.speed == .off)
            store.picked = AgentChoice(agent: "claude", model: "claude-haiku-4-5", permissionMode: "bypass")
            #expect(store.sendOptions(.options(options))?.speed == .off)
        }
        let older = store(try chat(#","agentId":"claude","model":"sonnet""#))
        #expect(older.sendOptions(.options(try Self.options()))?.speed == nil)
    }

    @Test func aSecondOfflineMessageCannotInheritFastFromTheFirst() async throws {
        let server = SessionTestServer()
        await server.goAway(true)
        await server.failReads(true)
        let store = ChatStore(key: SessionTestServer.key, cache: GRDBChatCache.inMemory(), transport: server, metadata: { _ in nil })
        let list = try FixtureTransport.fieldOptions(store.key.workspace.workspaceID, scenario: "fast")
        let opus = AgentChoice(agent: "claude", model: "claude-opus-5-5", permissionMode: "bypass")
        let menu = try #require(ComposerAgentMenu(list, wanted: opus, savedAgent: nil))
        store.picked = menu.pick(.fast(true))
        try await store.sender.send("First", options: #require(store.sendOptions(.options(list))))
        await store.sender.posting?.value
        #expect(store.sender.queue.delivered == nil && store.sender.queue.entries.first?.state == .waiting)

        let fast = try #require(ComposerAgentMenu(list, wanted: store.picked, savedAgent: store.savedAgent))
        store.picked = fast.pick(.model("claude-haiku-4-5"))
        let normal = try #require(ComposerAgentMenu(list, wanted: store.picked, savedAgent: store.savedAgent))
        #expect(normal.fast == nil)
        // The saved Off setting alone cannot prove the model offers a Fast button.
        let offline = try #require(ComposerAgentMenu(nil, wanted: normal.now, savedAgent: store.savedAgent))
        #expect(offline.fast == nil)
        try await store.sender.send("Second", options: #require(store.sendOptions(.options(list))))
        await store.sender.posting?.value
        let requests = try store.sender.queue.entries.map { try JSONDecoder().decode(CloudPromptRequest.self, from: $0.plainBody) }
        #expect(requests.map(\.model) == ["claude-opus-5-5", "claude-haiku-4-5"])
        #expect(requests.map(\.speed) == [.fast, .off])
    }

    @Test func aNewChatNeedsAChoiceEvenWithOnlyOneAvailableAgent() throws {
        let fresh = store(nil)
        #expect(fresh.sendOptions(nil) == nil)
        #expect(fresh.sendOptions(.notServed) == nil)
        let options = try Self.options()
        #expect(fresh.sendOptions(.options(options)) == nil)
        fresh.picked = AgentChoice(agent: "claude", model: "", permissionMode: "bypass")
        #expect(fresh.sendOptions(.options(options))?.model == "opus")
    }

    @Test func aChatContinuesWithItsOwnAgentWhileTheWorkspaceOffersIt() throws {
        let store = store(try chat(#","agentId":"claude","model":"sonnet","effort":"high""#))
        let options = try #require(store.sendOptions(.options(try Self.options())))
        #expect(options == SendOptions(agent: .claude, model: "sonnet", effort: "high", permissionMode: .bypass))
    }

    @Test func yourPickSurvivesAnUnreadListAndAMissingModel() throws {
        let store = store(try chat(#","agentId":"claude","model":"sonnet""#))
        store.picked = AgentChoice(agent: "claude", model: "opus", effort: "low", permissionMode: "plan")
        #expect(store.sendOptions(.options(try Self.options())) ==
                SendOptions(agent: .claude, model: "opus", effort: "low", permissionMode: .plan))
        store.picked = AgentChoice(agent: "claude", model: "retired", effort: "low", permissionMode: "plan")
        let wanted = SendOptions(agent: .claude, model: "retired", effort: "low", permissionMode: .plan)
        #expect(store.sendOptions(.options(try Self.options())) == wanted)
        #expect(store.sendOptions(nil) == wanted)
        #expect(store.sendOptions(.notServed) == wanted)
        let fresh = self.store(nil)
        fresh.picked = AgentChoice(agent: "codex", model: "gpt", permissionMode: "plan")
        #expect(fresh.sendOptions(.options(try Self.options())) == SendOptions(agent: .codex, model: "gpt", permissionMode: .plan))
    }

    @Test func aChatNeverSwitchesAgentBecauseTheServerRefusesIt() throws {
        let both = try Self.options(#"""
            {"id":"claude","name":"Claude","available":true,"defaultModel":"opus","models":[{"id":"opus","label":"Opus","effortLevels":[]}]},
            {"id":"codex","name":"Codex","available":true,"defaultModel":"gpt","models":[{"id":"gpt","label":"GPT","effortLevels":[]}]}
            """#)
        let store = store(try chat(#","agentId":"codex""#))
        // A saved agent without a saved model keeps the agent and takes its default model.
        #expect(store.sendOptions(.options(both)) == SendOptions(agent: .codex, model: "gpt", permissionMode: .bypass))
        store.picked = AgentChoice(agent: "claude", model: "opus", permissionMode: "plan")
        #expect(store.sendOptions(.options(both)) == SendOptions(agent: .codex, model: "gpt", permissionMode: .plan))
        store.picked = nil
        #expect(store.sendOptions(.options(try Self.options()))?.agent == .codex)
        // A chat with no agent yet may take any offered one.
        let fresh = self.store(try chat(""))
        fresh.picked = AgentChoice(agent: "codex", model: "gpt", permissionMode: "bypass")
        #expect(fresh.sendOptions(.options(both))?.agent == .codex)
    }

    @Test func anOlderServerOrAnUnreadListKeepsTheChatsOwnAgent() throws {
        let store = store(try chat(#","agentId":"codex","model":"gpt-5","effort":"high""#))
        let fallback = SendOptions(agent: .codex, model: "gpt-5", effort: "high")
        #expect(store.sendOptions(.notServed) == fallback)
        #expect(store.sendOptions(nil) == fallback)
    }

    @Test func aWorkspaceWithNoAgentThisAppCanUseCannotSend() throws {
        let store = store(try chat(#","agentId":"claude","model":"opus""#))
        let none = try Self.options(#"{"id":"claude","name":"Claude","available":false,"defaultModel":null,"models":[]}"#)
        #expect(store.sendOptions(.options(none)) == nil)
    }

    @Test func optionsAreReadOncePerWorkspaceAgainOnRequestAndForgottenWithAccess() async throws {
        let transport = OptionsScript()
        await transport.answer(try Self.options())
        let workspaces = WorkspaceStore(owner: Self.owner, transport: transport, now: Date.init)
        await workspaces.loadAgentOptions(Self.workspace)
        await workspaces.loadAgentOptions(Self.workspace)
        #expect(await transport.reads == 1)
        #expect(workspaces.agentOptions(Self.workspace)?.value == .options(try Self.options()))

        await transport.answer(nil)
        await workspaces.loadAgentOptions(Self.workspace, again: true)
        #expect(await transport.reads == 2)
        #expect(workspaces.agentOptions(Self.workspace)?.value == .notServed)

        workspaces.revoke(Self.workspace.workspaceID)
        #expect(workspaces.agentOptions(Self.workspace) == nil)
        await workspaces.loadAgentOptions(Self.workspace)
        #expect(await transport.reads == 2)
    }
}

private actor OptionsScript: ShellTransport {
    private(set) var reads = 0
    private var next: CloudAgentOptions?

    func answer(_ options: CloudAgentOptions?) { next = options }

    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? {
        reads += 1
        return next
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> {
        throw ShellError.missingFixture
    }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        throw ShellError.missingFixture
    }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse {
        throw ShellError.missingFixture
    }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        throw ShellError.missingFixture
    }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        throw ShellError.missingFixture
    }
    func send(_ key: ChatCacheKey, body: Data) -> CloudSendOutcome { .refused("unexpected_send") }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        throw ShellError.missingFixture
    }
}
