import Foundation
import Testing
@testable import ZerosCore

struct LiveAskTests {
    private let at = Date(timeIntervalSince1970: 1_700_000_000)

    private func frame(_ json: String) throws -> BridgeServerFrame { try BridgeServerFrame.parse(Data(json.utf8)) }

    private func decoded(_ text: String) throws -> [String: CloudJSONValue] {
        try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(text.utf8))
    }

    private let question = #"""
    {"id":"f1","source":"engine","timestamp":1,"type":"AGENT_QUESTION_REQUEST","agentId":"claude","chatId":"chat","questionId":"question",
     "request":{"sessionId":"exec","questionId":"question","nativeRequestId":"native-question","source":"native_rpc","blocking":true,
       "questions":[{"id":"route","prompt":"Choose a route","options":[{"id":"A","label":"A"},{"id":"B","label":"B","description":"Slower"}],
         "allowOther":true,"defaultOptionIds":["A"]}]}}
    """#

    private let permission = #"""
    {"id":"f2","source":"engine","timestamp":1,"type":"AGENT_PERMISSION_REQUEST","agentId":"claude","chatId":"chat","permissionId":"perm",
     "request":{"sessionId":"session","executionId":"exec","toolCall":{"toolCallId":"t","title":"Bash","rawInput":{"command":"pnpm test","description":"Runs the tests"}},
       "options":[{"optionId":"a1","name":"Allow once","kind":"allow_once"},{"optionId":"a2","name":"Allow for this chat","kind":"allow_always"},
         {"optionId":"r1","name":"Deny","kind":"reject_once"}]}}
    """#

    @Test func readsQuestionsAndApprovalsAsTheWorkerSendsThem() throws {
        guard case .ask(.question(let ask)) = try frame(question) else { Issue.record("not a question"); return }
        #expect(ask.id == "question" && ask.executionId == "exec" && ask.nativeRequestId == "native-question" && ask.blocking)
        #expect(ask.items.first?.options.map(\.id) == ["A", "B"] && ask.items.first?.defaults == ["A"])
        #expect(ask.items.first?.allowOther == true && ask.items.first?.multiSelect == false)
        guard case .ask(.approval(let approval)) = try frame(permission) else { Issue.record("not an approval"); return }
        #expect(approval.executionId == "exec" && approval.title == "Bash" && approval.detail == "pnpm test")
        #expect(approval.isCommand && approval.summary == "Runs the tests")
        #expect(approval.allowOnce?.id == "a1" && approval.lasting.map(\.id) == ["a2"] && approval.deny?.id == "r1")
        #expect(approval.unknown.isEmpty)
        let automatic = permission.replacingOccurrences(of: #""options":"#, with: #""autoResolution":"allow_once","options":"#)
        #expect(try frame(automatic) == .ignored)
        #expect(try frame(#"{"type":"AGENT_QUESTION_SETTLED","chatId":"chat","questionId":"question","outcome":"answered"}"#)
            == .settled(chatId: "chat", askID: "q:question", outcome: .answered))
        #expect(try frame(#"{"type":"WORKSPACE_RESPONSE","requestId":"r","op":"AGENT_QUESTION_RESPONSE","result":{"accepted":true}}"#)
            == .accepted(requestId: "r"))
        #expect(try frame(#"{"type":"SOMETHING_NEW"}"#) == .ignored)
    }

    @Test func keepsEachLastingChoiceUnderTheProvidersOwnName() throws {
        // Codex: a remembered command rule and a host rule are both "allow always", and blocking a host is no plain Deny.
        let codex = permission.replacingOccurrences(of: #"{"optionId":"a2","name":"Allow for this chat","kind":"allow_always"},"#, with:
            #"{"optionId":"rule","name":"Approve and remember command rule: pnpm vitest","kind":"allow_always"},{"optionId":"host","name":"Approve and allow example.com","kind":"allow_always"},"#)
            .replacingOccurrences(of: #"{"optionId":"r1","name":"Deny","kind":"reject_once"}"#,
                                  with: #"{"optionId":"block","name":"Deny and block example.com","kind":"reject_always"}"#)
        guard case .ask(.approval(let approval)) = try frame(codex) else { Issue.record("not an approval"); return }
        #expect(approval.deny == nil && approval.allowOnce?.id == "a1")
        #expect(approval.lasting.map(\.name) == ["Approve and remember command rule: pnpm vitest", "Approve and allow example.com",
                                                 "Deny and block example.com"])
    }

    @Test func refusesAQuestionWhoseQuestionsShareAnID() throws {
        let twice = question.replacingOccurrences(of: #""defaultOptionIds":["A"]}]"#,
                                                  with: #""defaultOptionIds":["A"]},{"id":"route","prompt":"Again","options":[],"allowOther":true}]"#)
        #expect(try frame(twice) == .ignored)
    }

    @Test func showsEachArgumentOfACommandListOnItsOwn() throws {
        let argv = permission.replacingOccurrences(of: #""command":"pnpm test""#, with: #""command":["tool","a b","it's",""]"#)
        guard case .ask(.approval(let approval)) = try frame(argv) else { Issue.record("not an approval"); return }
        #expect(approval.detail == #"tool 'a b' 'it'\''s' ''"#)
    }

    @Test func answersAQuestionTheAgentDidNotWaitOnAndWordsTheNextMessage() throws {
        var session = LiveAskSession(chatId: "chat", agentId: "codex")
        _ = session.receive(.ready(capabilities: []))
        let later = question.replacingOccurrences(of: #""blocking":true"#, with: #""blocking":false"#)
        guard case .ask(let ask) = try frame(later), case .question(let asked) = ask else { Issue.record("no ask"); return }
        _ = session.receive(.ask(ask))
        #expect(session.asks.count == 1)
        let answers = [LiveAnswer(questionId: "route", selectedOptionIds: ["B"], freeText: "but not on Friday")]
        #expect(session.send(.answer(asked, answers), requestId: "r") == .answer(asked, answers))
        #expect(asked.followUp(answers) == "Answering your question(s):\n- Choose a route → B, but not on Friday")
    }

    @Test func theRunningUserBelongsToThisExecutionOnly() throws {
        var session = LiveAskSession(chatId: "chat", agentId: "claude")
        _ = session.receive(try frame(#"{"type":"AGENT_SESSION_LOADED","executionId":"exec","actingUserId":"me"}"#))
        #expect(session.actingUserId == "me")
        _ = session.receive(.turn(chatId: "other", executionId: "exec", actingUserId: nil))
        _ = session.receive(.turn(chatId: "chat", executionId: "old", actingUserId: nil))
        #expect(session.actingUserId == "me")
        _ = session.receive(try frame(#"""
        {"type":"AGENT_SESSION_UPDATE","chatId":"chat","executionId":"exec",
         "notification":{"update":{"sessionUpdate":"turn_state","state":"completed","actingUserId":"me"}}}
        """#))
        #expect(session.actingUserId == nil)
        _ = session.receive(.turn(chatId: "chat", executionId: "exec", actingUserId: "other"))
        #expect(session.actingUserId == "other")
        session.reset()
        #expect(session.actingUserId == nil)
    }

    @Test func connectsLoadsAnswersOnceAndClearsWhenSettled() throws {
        var session = LiveAskSession(chatId: "chat", agentId: "claude")
        #expect(session.receive(.ready(capabilities: ["answer-receipts-v1"])) == [.connected, .load(agentId: "claude", chatId: "chat")])
        #expect(session.receive(.ready(capabilities: [])).isEmpty)
        guard case .ask(let ask) = try frame(question), case .question(let asked) = ask else { Issue.record("no ask"); return }
        _ = session.receive(.ask(ask))
        _ = session.receive(.ask(ask))
        #expect(session.asks.count == 1)
        let reply = BridgeClientFrame.answer(asked, [LiveAnswer(questionId: "route", selectedOptionIds: ["A"])])
        #expect(session.send(reply, requestId: "r1") == reply)
        #expect(session.send(reply, requestId: "r2") == nil)
        #expect(session.answers["q:question"] == .sending)
        _ = session.receive(.failed(requestId: "r1", code: "invalid-params", message: "Pick an option"))
        #expect(session.answers["q:question"] == .refused("Pick an option"))
        #expect(session.send(reply, requestId: "r3") == reply)
        session.timedOut("r3")
        #expect(session.answers["q:question"] == .unconfirmed)
        _ = session.receive(.settled(chatId: "chat", askID: "q:question"))
        #expect(session.asks.isEmpty && session.answers.isEmpty)
        // Another chat's asks never show here.
        let other = question.replacingOccurrences(of: #""chatId":"chat""#, with: #""chatId":"other""#)
        _ = session.receive(try frame(other))
        #expect(session.asks.isEmpty)
    }

    @Test func encodesFramesTheWorkerAccepts() throws {
        guard case .ask(.question(let asked)) = try frame(question), case .ask(.approval(let approval)) = try frame(permission)
        else { Issue.record("no asks"); return }
        let connected = try decoded(BridgeClientFrame.connected.encoded(id: "c", at: at))
        #expect(connected["type"] == .string("CONNECTED") && connected["protocolVersion"] == .integer(22)
            && connected["capabilities"] == .array([]) && connected["source"] == .string("browser") && connected["timestamp"] == .integer(1_700_000_000_000))
        let load = try decoded(BridgeClientFrame.load(agentId: "claude", chatId: "chat").encoded(id: "l", at: at))
        #expect(load["adoptOnly"] == .bool(true) && load["chatId"] == .string("chat") && load["agentId"] == .string("claude"))
        let allow = try decoded(BridgeClientFrame.approve(approval, optionId: "a1").encoded(id: "p", at: at))
        #expect(allow["type"] == .string("AGENT_PERMISSION_RESPONSE") && allow["executionId"] == .string("exec")
            && allow["permissionId"] == .string("perm")
            && allow["response"] == .object(["outcome": .object(["outcome": .string("selected"), "optionId": .string("a1")])]))
        let answer = try decoded(BridgeClientFrame.answer(asked, [LiveAnswer(questionId: "route", selectedOptionIds: [],
                                                                            freeText: "Via the coast")]).encoded(id: "q", at: at))
        #expect(answer["nativeRequestId"] == .string("native-question") && answer["questionId"] == .string("question"))
        #expect(answer["response"] == .object(["outcome": .object(["outcome": .string("answered"), "answers": .array([
            .object(["questionId": .string("route"), "selectedOptionIds": .array([]), "freeText": .string("Via the coast")]),
        ])])]))
    }

    @Test func ticketOffersExplicitWakeAndOnlySecureSockets() {
        let ticket = CloudBridgeTicket(url: "wss://relay.example/v2/cloud/workspaces/w/bridge",
                                       protocols: ["zeros.cloud.v2", "ticket.zw2c_x"], expiresAt: "2026-12-15T10:00:00Z")
        #expect(ticket.offeredProtocols == ["zeros.cloud.v2", "ticket.zw2c_x", "zeros.cloud.v2.explicit-wake"])
        #expect(ticket.socketURL != nil)
        #expect(CloudBridgeTicket(url: "ws://relay.example/x", protocols: [], expiresAt: "").socketURL == nil)
    }

    @Test func asksForATicketWithoutWakingTheWorkspace() throws {
        let workspace = try #require(URL(string: "https://api.example.test/v1/cloud-v2/workspaces/w1"))
        let request = try CloudBridge.connectRequest(workspace: workspace, idempotencyKey: "k1")
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "https://api.example.test/v1/cloud-v2/workspaces/w1/connect?wakePolicy=explicit")
        #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == "k1")
        #expect(request.value(forHTTPHeaderField: "X-Zeros-Client-Features")?.contains("workspace-repositories-v1") == true)
        #expect(request.httpBody.map { String(decoding: $0, as: UTF8.self) } == #"{"wake":false}"#)
    }
}
