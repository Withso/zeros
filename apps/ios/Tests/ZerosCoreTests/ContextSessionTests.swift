import Foundation
import Testing
@testable import ZerosCore

struct ContextSessionTests {
    @Test func identicalReadingsFromDifferentRunsStayDistinct() throws {
        func event(_ run: String, agent: String = "claude") throws -> WorkspaceFrame {
            let json = #"{"type":"AGENT_SESSION_UPDATE","agentId":"\#(agent)","chatId":"one","executionId":"\#(run)","notification":{"sessionId":"\#(run)","update":{"sessionUpdate":"usage_update","used":800}}}"#
            return try .parse(Data(json.utf8))
        }
        #expect(try event("first") != event("second"))
        #expect(try event("first") != event("first", agent: "codex"))
    }
}
