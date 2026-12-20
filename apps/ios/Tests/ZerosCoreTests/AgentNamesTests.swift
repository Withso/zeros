import Testing
@testable import ZerosCore

/// The boards name agents and models in three ways: the chip's "Claude · Opus 5.5", the sheet's "Claude Code" and
/// "Opus 5.5", and the start of a session's "Claude Code · Opus 5.5".
struct AgentNamesTests {
    @Test func eachAgentKnownToThisVersionHasItsFullName() {
        #expect(AgentNames.product(agentID: "claude", name: "Claude") == "Claude Code")
        #expect(AgentNames.product(agentID: "codex", name: "Codex") == "Codex")
        #expect(AgentNames.product(agentID: "cursor", name: "Cursor") == "Cursor")
        // A newer server's agent keeps the server's name.
        #expect(AgentNames.product(agentID: "gemini", name: "Gemini") == "Gemini")
    }

    @Test func aModelDropsItsOwnAgentsNameButKeepsAnotherMakers() {
        #expect(AgentNames.model("Claude Opus 5.5", agentName: "Claude") == "Opus 5.5")
        #expect(AgentNames.model("Cursor Grok 4.5", agentName: "Cursor") == "Grok 4.5")
        #expect(AgentNames.model("Claude Opus 5.5", agentName: "Cursor") == "Claude Opus 5.5")
        #expect(AgentNames.model("GPT-6.2 Sol", agentName: "Codex") == "GPT-6.2 Sol")
        // A label that is only the agent's name stays whole, as does any label beside an unnamed agent.
        #expect(AgentNames.model("Claude", agentName: "Claude") == "Claude")
        #expect(AgentNames.model("Claude Opus 5.5", agentName: "") == "Claude Opus 5.5")
        // Only a whole word is the agent's name.
        #expect(AgentNames.model("Claudette 1", agentName: "Claude") == "Claudette 1")
    }

    @Test func theChipNamesTheAgentThenItsModel() {
        #expect(AgentNames.chip(agentName: "Claude", modelLabel: "Claude Opus 5.5") == "Claude · Opus 5.5")
        #expect(AgentNames.chip(agentName: "Codex", modelLabel: "GPT-6.2 Sol") == "Codex · GPT-6.2 Sol")
        #expect(AgentNames.chip(agentName: "", modelLabel: "Auto") == "Auto")
    }

    @Test func aSavedClaudeModelIdReadsAsItsFamilyAndVersion() {
        #expect(AgentNames.model(id: "claude-opus-5-5") == "Opus 5.5")
        #expect(AgentNames.model(id: "claude-opus-5-5[1m]") == "Opus 5.5")
        #expect(AgentNames.model(id: "claude-opus-5") == "Opus 5")
        #expect(AgentNames.model(id: "claude-haiku-4-5-20251001") == "Haiku 4.5")
        #expect(AgentNames.model(id: "claude-3-5-sonnet-20241022") == "Sonnet 3.5")
        // Ids it can't read, and other makers' ids, stay as they are.
        #expect(AgentNames.model(id: "claude-next") == "claude-next")
        #expect(AgentNames.model(id: "gpt-6.2-sol") == "gpt-6.2-sol")
        #expect(AgentNames.model(id: "default") == "default")
    }
}
