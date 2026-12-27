import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct ComposerAgentMenuTests {
    private static let list = Data("""
        {"workspaceId":"w","defaultPermissionMode":"bypass",
         "permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"},
                            {"id":"ask","label":"Ask"}],
         "agents":[
          {"id":"claude","name":"Claude","available":true,"defaultModel":"opus","models":[
            {"id":"opus","label":"Claude Opus 5.6","defaultEffort":"medium",
             "effortLevels":["low","medium","high","xhigh","max","ultracode"]},
            {"id":"sonnet","label":"Claude Sonnet 5.6","effortLevels":["low","high"]},
            {"id":"haiku","label":"Claude Haiku 5.5","effortLevels":[]}]},
          {"id":"codex","name":"Codex","available":true,"defaultModel":"sol","models":[
            {"id":"sol","label":"GPT-6.1 Sol","defaultEffort":"max","effortLevels":["max","ultracode","persistent"]}]},
          {"id":"cursor","name":"Cursor","available":false,"defaultModel":null,"models":[]}]}
        """.utf8)

    private let lastRun = AgentChoice(agent: "claude", model: "opus", effort: "high", permissionMode: "")

    private func menu(_ wanted: AgentChoice?, saved: String? = "claude",
                      couldntLoad: Bool = false) throws -> ComposerAgentMenu {
        let options = try JSONDecoder().decode(CloudAgentOptions.self, from: Self.list)
        return try #require(ComposerAgentMenu(options, wanted: wanted, savedAgent: saved, couldntLoad: couldntLoad))
    }

    @Test func itShowsTheAgentsModelsAndWhatTheChosenOneCanDo() throws {
        let menu = try menu(lastRun)
        #expect(menu.agentName == "Claude Code" && menu.name == "Opus 5.6")
        #expect(menu.models.map(\.name) == ["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"])
        #expect(menu.now == AgentChoice(agent: "claude", model: "opus", effort: "high", permissionMode: "bypass"))
        #expect(menu.efforts.map(\.name) == ["Low", "Medium", "High", "Extra High", "Max", "Ultracode"])
        // This version couldn't send the third one.
        #expect(menu.modes.map(\.name) == ["Full access", "Plan"])
        #expect(menu.fast == nil && !menu.isPlan)
    }

    @Test func onlyTheModelsOwnStepsAreShown() throws {
        let sonnet = try menu(menu(lastRun).pick(.model("sonnet")))
        #expect(sonnet.efforts.map(\.id) == ["low", "high"] && sonnet.now.effort == "high")
        let haiku = try menu(menu(lastRun).pick(.model("haiku")))
        #expect(haiku.efforts.isEmpty && haiku.now.effort == nil)
        let codex = try menu(AgentChoice(agent: "codex", model: "sol", permissionMode: ""), saved: "codex")
        #expect(codex.efforts.map(\.name) == ["Max", "Ultra", "Persistent"])
    }

    @Test func aChoiceStartsFromWhatIsShownNotFromWhatIsGone() throws {
        let menu = try menu(AgentChoice(agent: "claude", model: "retired", effort: "max", permissionMode: "plan"))
        #expect(menu.name == "Opus 5.6" && menu.isPlan)
        let low = try self.menu(menu.pick(.effort("low")))
        #expect(low.now == AgentChoice(agent: "claude", model: "opus", effort: "low", permissionMode: "plan"))
        #expect(low.pick(ComposerAgentMenu.planOff).permissionMode == "bypass")
        #expect(low.pick(.retry) == low.now)
    }

    @Test func anotherAgentStartsANewChatOnceThisOneHasBegun() throws {
        #expect(try menu(lastRun).otherAgents == [.init(id: "codex", name: "Codex", standing: .startsNewChat),
                                                  .init(id: "cursor", name: "Cursor", standing: .notSetUp)])
        let new = try menu(nil, saved: nil)
        #expect(new.name == "Opus 5.6" && new.otherAgents.map(\.standing) == [.ready, .notSetUp])
        // It begins with its own model and effort, and keeps the mode.
        let codex = try menu(new.pick(.agent("codex")), saved: nil)
        #expect(codex.now == AgentChoice(agent: "codex", model: "sol", effort: "max", permissionMode: "bypass"))
        #expect(codex.otherAgents.map(\.id) == ["claude", "cursor"])
    }

    @Test func aChatWhoseAgentIsGoneShowsItAndTheOthers() throws {
        let menu = try menu(AgentChoice(agent: "cursor", model: "grok-4.7", permissionMode: ""), saved: "cursor")
        #expect(menu.agentName == "Cursor" && menu.models == [.init(id: "grok-4.7", name: "grok-4.7")])
        #expect(menu.efforts.isEmpty && menu.otherAgents.map(\.id) == ["claude", "codex"])
    }

    @Test func withoutTheListTheChatGoesOnWithWhatItHas() throws {
        let run = AgentChoice(agent: "claude", model: "claude-opus-5-6[1m]", effort: "high", permissionMode: "plan")
        let menu = try #require(ComposerAgentMenu(nil, wanted: run, savedAgent: "claude", couldntLoad: true))
        #expect(menu.agentName == "Claude Code" && menu.name == "Opus 5.6" && menu.models.count == 1)
        #expect(menu.couldntLoad && menu.isPlan && menu.now == run)
        #expect(menu.efforts.isEmpty && menu.modes.isEmpty && menu.otherAgents.isEmpty)
        // One read before still counts when reading it again fails.
        #expect(try !self.menu(run, couldntLoad: true).couldntLoad)
    }

    @Test func aChatThatNamesNoModelIsCalledByItsAgent() {
        let codex = AgentChoice(agent: "codex", model: "", permissionMode: "")
        let menu = ComposerAgentMenu(nil, wanted: codex, savedAgent: "codex")
        #expect(menu?.name == "Codex" && menu?.models == [])
        #expect(ComposerAgentMenu(nil, wanted: nil, savedAgent: nil, couldntLoad: true) == nil)
    }
}
