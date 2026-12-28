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
