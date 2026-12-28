import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct SessionContextReadingsTests {
    private let choice = AgentChoice(agent: "claude", model: "opus", permissionMode: "")
    private let readings = SessionContextReadings(chat: "one")

    private func usage(_ chat: String = "one", agent: String = "claude", run: String = "a") -> WorkspaceNews {
        .session(chatID: chat, update: ["sessionUpdate": .string("usage_update"), "used": .integer(124), "size": .integer(200)],
                 agentID: agent, executionID: run)
    }

    @Test func onlyFreshPlanNumbersAreShown() throws {
        let options = try FixtureTransport.fieldOptions("workspace", scenario: "plan")
        let agent = options.agent("claude")
        let plan = try #require(ComposerPlanUsage.reading(agent))
        #expect(plan.agent == "Claude" && plan.limits.map(\.percent) == [38, 91])
        #expect(ComposerPlanUsage.reading(agent, now: Date.now.addingTimeInterval(301)) == nil)
        for scenario in ["private", "key"] {
            let hidden = try FixtureTransport.fieldOptions("workspace", scenario: scenario)
            #expect(ComposerPlanUsage.reading(hidden.agent("claude")) == nil)
        }
    }

    @Test func onlyTheSameChatAgentAndModel() {
        readings.take(usage("two"), for: choice)
        readings.take(usage(agent: "codex"), for: choice)
        #expect(readings.usage(for: choice) == nil)
        readings.take(usage(), for: choice)
        #expect(readings.usage(for: choice)?.percent == 62)
        var other = choice
        other.model = "sonnet"
        #expect(readings.usage(for: other) == nil)
        other = choice
        other.agent = "codex"
        #expect(readings.usage(for: other) == nil)
    }

    @Test func newSessionForgetsTheOldOneAndItsLateUpdates() {
        readings.take(usage(), for: choice)
        readings.opened("a")
        #expect(readings.usage(for: choice)?.percent == 62)
        readings.opened("b")
        readings.take(usage(), for: choice)
        #expect(readings.usage(for: choice) == nil)
        readings.take(usage(run: "b"), for: choice)
        #expect(readings.usage(for: choice)?.percent == 62)
    }

    @Test func aHelpersCompactDoesNotClearTheChatsReading() {
        readings.take(usage(), for: choice)
        readings.take(.session(chatID: "one", update: ["sessionUpdate": "tool_call", "kind": "compaction",
            "toolCallId": "child", "parentToolId": "parent", "status": "completed"],
            agentID: "claude", executionID: "a"), for: choice)
        #expect(readings.usage(for: choice)?.percent == 62)
    }

    @Test func onlyCompletedCompactionClearsTheReading() {
        readings.take(usage(), for: choice)
        func compact(_ status: String) {
            readings.take(.session(chatID: "one", update: ["sessionUpdate": .string("tool_call"),
                "kind": .string("compaction"), "toolCallId": .string("c"), "status": .string(status)],
                agentID: "claude", executionID: "a"), for: choice)
        }
        compact("failed")
        #expect(readings.usage(for: choice)?.percent == 62)
        compact("in_progress")
        #expect(readings.usage(for: choice)?.percent == 62)
        readings.take(.session(chatID: "one", update: ["sessionUpdate": .string("tool_call_update"),
            "toolCallId": .string("c"), "status": .string("completed")], agentID: "claude", executionID: "a"), for: choice)
        #expect(readings.usage(for: choice) == nil)
        readings.take(usage(), for: choice)
        readings.compacted("c")
        #expect(readings.usage(for: choice)?.percent == 62)
        readings.take(.session(chatID: "one", update: ["sessionUpdate": .string("tool_call"),
            "kind": .string("compaction"), "toolCallId": .string("next"), "status": .string("completed")],
            agentID: "claude", executionID: "a"), for: choice)
        #expect(readings.usage(for: choice) == nil)
    }
}
