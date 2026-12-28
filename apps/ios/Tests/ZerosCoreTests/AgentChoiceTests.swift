import Foundation
import Testing
@testable import ZerosCore

struct AgentChoiceTests {
    private func options() throws -> CloudAgentOptions {
        let url = try #require(Bundle.module.url(forResource: "workspace-agent-options-response", withExtension: "json",
                                                 subdirectory: "Fixtures"))
        return try JSONDecoder().decode(CloudAgentOptions.self, from: Data(contentsOf: url))
    }

    @Test func aModelWithoutFastExplicitlyChoosesNormalWhenTheServerKnowsSpeed() throws {
        let list = try JSONDecoder().decode(CloudAgentOptions.self, from: Data("""
        {"workspaceId":"w","agents":[{"id":"claude","name":"Claude","available":true,"models":[
          {"id":"haiku","label":"Haiku","effortLevels":[],"supportsFast":false}]}],
         "permissionModes":[{"id":"bypass","label":"Full access"}],"defaultPermissionMode":"bypass"}
        """.utf8))
        let choice = AgentChoice(agent: "claude", model: "haiku", permissionMode: "bypass")
        #expect(list.requested(choice, keeping: "claude")?.speed == .off)
        #expect(try options().choice(preferring: nil)?.speed == nil)
    }

    @Test func aChatKeepsItsAgentModelAndEffortWhileTheWorkspaceStillOffersThem() throws {
        let preferred = AgentChoice(agent: "cursor", model: "grok-4.7", effort: "high", permissionMode: "plan")
        #expect(try options().choice(preferring: preferred) == preferred)
    }

    @Test func aChatKeepsTheAgentItStartedWith() throws {
        let options = try options()
        let picked = AgentChoice(agent: "claude", model: "claude-sonnet-5-5", permissionMode: "plan")
        // Another agent's pick keeps the chat's agent and its mode, with that agent's default model.
        #expect(options.choice(preferring: picked, keepingAgent: "cursor")
                == AgentChoice(agent: "cursor", model: "grok-4.7", effort: "xhigh", permissionMode: "plan"))
        // A saved agent with no saved model gets that agent's default model, not the workspace's first agent.
        #expect(options.choice(preferring: AgentChoice(agent: "cursor", model: "", permissionMode: ""), keepingAgent: "cursor")?.agent
                == "cursor")
        #expect(options.choice(preferring: picked, keepingAgent: "claude") == options.choice(preferring: picked))
        #expect(options.choice(preferring: picked, keepingAgent: nil) == options.choice(preferring: picked))
        // An agent the workspace no longer offers can't continue the chat.
        #expect(options.choice(preferring: nil, keepingAgent: "codex") == nil)
    }

    @Test func withoutAPreferenceTheFirstOfferedAgentAndItsDefaultsAreChosen() throws {
        let choice = try options().choice(preferring: nil)
        #expect(choice == AgentChoice(agent: "claude", model: "claude-opus-5-5[1m]", effort: "medium", permissionMode: "bypass"))
    }

    @Test func anAgentThatIsNotSetUpIsNeverChosen() throws {
        let options = try options()
        #expect(options.offeredAgents.map(\.id) == ["claude", "cursor"])
        #expect(options.unofferedAgents.map(\.id) == ["codex"])
        let choice = options.choice(preferring: AgentChoice(agent: "codex", model: "gpt-5", effort: "high", permissionMode: "plan"))
        #expect(choice == AgentChoice(agent: "claude", model: "claude-opus-5-5[1m]", effort: "medium", permissionMode: "plan"))
    }

    @Test func aModelOrEffortTheWorkspaceNoLongerOffersFallsBackToTheDefault() throws {
        let options = try options()
        let gone = options.choice(preferring: AgentChoice(agent: "claude", model: "auto", effort: "max", permissionMode: "ask"))
        #expect(gone == AgentChoice(agent: "claude", model: "claude-opus-5-5[1m]", effort: "medium", permissionMode: "bypass"))
        // A model without effort levels sends none.
        let haiku = options.choice(preferring: AgentChoice(agent: "claude", model: "claude-haiku-4-5", effort: "high",
                                                           permissionMode: "bypass"))
        #expect(haiku?.effort == nil && haiku?.model == "claude-haiku-4-5")
        // A model with levels but no default sends none, so the server picks.
        let sonnet = options.choice(preferring: AgentChoice(agent: "claude", model: "claude-sonnet-5-5[1m]", effort: nil,
                                                            permissionMode: "bypass"))
        #expect(sonnet?.effort == nil)
    }

    @Test func noOfferedAgentMeansNoChoice() throws {
        let none = try JSONDecoder().decode(CloudAgentOptions.self, from: Data("""
        {"workspaceId":"w","agents":[{"id":"claude","name":"Claude","available":false,"defaultModel":null,"models":[]},
         {"id":"newagent","name":"New","available":true,"defaultModel":"m","models":[{"id":"m","label":"M","effortLevels":[]}]}],
         "permissionModes":[{"id":"bypass","label":"Full access"}],"defaultPermissionMode":"bypass"}
        """.utf8))
        #expect(none.choice(preferring: nil) == nil)
        #expect(none.offeredAgents.isEmpty)
    }
}
