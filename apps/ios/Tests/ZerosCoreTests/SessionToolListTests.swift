import Foundation
import Testing
@testable import ZerosCore

struct SessionToolListTests {
    private func json(_ text: String) throws -> CloudJSONValue {
        try JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8))
    }

    @Test func theNewestAnswerBecomesRowsWithOneWordEach() throws {
        let list = try SessionToolList(json(#"""
        {"state":"ready","entries":[{"id":"old","name":"old","status":"connected"}],"groups":[
          {"kind":"plugins","state":"ready","entries":[{"id":"p","name":"Plugin","status":"enabled"}]},
          {"kind":"mcp","state":"partial","detail":"Not all have answered.","entries":[
            {"id":"1","name":"off","status":"disabled"},
            {"id":"2","name":"left-out","status":"excluded"},
            {"id":"3","name":"zeta","status":"connected","toolCount":12},
            {"id":"4","name":"generated","label":"Linear · Acme","status":"needs-auth","detail":"Sign in on the web."},
            {"id":"5","name":"broken","status":"error"},
            {"id":"6","name":"expired","status":"error","canAuthenticate":true},
            {"id":"7","name":"later","status":"deferred"},
            {"id":"8","name":"soon","status":"connecting"},
            {"id":"9","name":"gone","status":"unavailable"},
            {"id":"10","name":"cursor's","status":"unverified"},
            {"id":"11","name":"new word","status":"dreaming"},
            {"id":"12","name":"Alpha","status":"loaded","source":"local"},
            {"id":"13","name":"beta","status":"available"},
            {"name":"no id","status":"connected"}]}]}
        """#))
        #expect(list.tools.map { "\($0.name): \($0.state.word)" } == [
            "broken: Couldn't connect", "expired: Needs you to sign in", "gone: Couldn't connect",
            "Linear · Acme: Needs you to sign in", "Alpha: Connected", "beta: Connected", "cursor's: Not verified", "later: Not verified",
            "new word: Not verified", "soon: Connecting", "zeta: Connected",
            "left-out: Off", "off: Off",
        ])
        #expect(list.count == 11 && !list.isComplete && list.note == "Not all have answered.")
        #expect(list.tools[10].toolCount == 12 && list.tools[3].detail == "Sign in on the web.")
    }

    @Test func theServerNeverClaimsALiveConnection() throws {
        let answer = try JSONDecoder().decode(CloudChatTools.self, from: Data(#"""
        {"tools":[
          {"id":"a","name":"A","enabled":true,"state":"stale","lastState":"connected","observedAt":123},
          {"id":"b","name":"B","enabled":false,"state":"needs-auth"},
          {"id":"c","name":"C","enabled":true,"state":"off"},
          {"id":"d","name":"D","enabled":true,"state":"needs-auth"},
          {"id":"e","name":"E","enabled":true,"state":"unknown"},
          {"id":"f","name":"F","enabled":true,"state":"connected"}]}
        """#.utf8))
        let list = SessionToolList(server: answer)
        #expect(list.tools.map(\.name) == ["D", "A", "E", "F", "B", "C"])
        #expect(list.tools.map(\.state) == [.needsSignIn, .notVerified, .notVerified, .notVerified, .off, .off])
        #expect(list.tools.allSatisfy { $0.detail == nil && $0.toolCount == nil })
    }

    @Test func aCodexEnvironmentKeepsTheDriverKeySeparateFromItsRow() throws {
        let key = "Docs_aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa"
        let list = try SessionToolList(["state": "ready", "entries": [
            ["id": "@env/a", "name": .string(key), "label": "Docs", "status": "needs-auth"],
            ["id": "@env/b", "name": "Other", "status": "needs-auth"]
        ]])
        #expect(list.tools.map(\.id) == ["@env/a", "@env/b"])
        #expect(list.tools.map(\.signInID) == [key, nil])
    }

    @Test func anOlderAnswerIsAPlainList() throws {
        let list = try SessionToolList(json(#"""
        {"state":"ready","entries":[
          {"id":"a","name":"github","status":"connected","environmentId":"env-1"},
          {"id":"b","name":"github","status":"error"},{"id":"c","name":"Docs","status":"connected"}]}
        """#))
        #expect(list.tools.map(\.name) == ["github (Thread)", "Docs", "github (env-1)"])
        #expect(list.isComplete && list.note == nil)
    }

    @Test func noAgentOrNothingYetIsAnEmptyListNotAFailure() throws {
        #expect(try SessionToolList(json(#"{"state":"unsupported","entries":[]}"#)).tools.isEmpty)
        let waiting = try SessionToolList(json(#"""
        {"state":"partial","detail":"Claude reports its MCP servers after the next message starts.","entries":[]}
        """#))
        #expect(waiting.tools.isEmpty && !waiting.isComplete && waiting.note?.hasPrefix("Claude reports") == true)
        #expect(try SessionToolList(json(#"{"state":"ready","entries":[],"groups":[]}"#)).tools.isEmpty)
        #expect(throws: UnreadableList.self) { try SessionToolList(json(#"{"ok":true}"#)) }
    }
}

struct SessionUsageTests {
    private let english = Locale(identifier: "en_US")

    private func update(_ fields: [String: CloudJSONValue]) -> CloudJSONValue {
        .object(fields.merging(["sessionUpdate": .string("usage_update")]) { $1 })
    }

    @Test func bothNumbersGiveASentenceAndAPercentage() {
        var usage = SessionUsage()
        #expect(usage.text(locale: english) == nil && usage.percent == nil)
        let isUsage = usage.take(update(["used": .integer(124_000), "size": .number(200_000),
                                         "autoCompactAt": .integer(160_000)]))
        #expect(isUsage)
        #expect(usage.text(locale: english) == "124,000 of 200,000 tokens" && usage.percent == 62)
        #expect(usage.autoCompactAt == 160_000)
    }

    @Test func whatIsLeftOutStays() {
        var usage = SessionUsage()
        usage.take(update(["used": .integer(1_000), "size": .integer(200_000), "autoCompactAt": .integer(9)]))
        usage.take(update(["used": .integer(250_000), "size": .string("?")]))
        #expect(usage.size == 200_000 && usage.autoCompactAt == 9 && usage.percent == 100)
        usage.take(update(["autoCompactAt": .null, "used": .integer(-5)]))
        #expect(usage.autoCompactAt == nil && usage.used == 250_000)
        let isOther = usage.take(.object(["sessionUpdate": .string("agent_message_chunk"), "used": .integer(1)]))
        #expect(!isOther && usage.used == 250_000)
    }

    @Test func anUnknownSizeShowsOnlyWhatIsUsed() {
        var usage = SessionUsage()
        usage.take(update(["used": .integer(900), "size": .integer(0)]))
        #expect(usage.text(locale: english) == "900 tokens" && usage.percent == nil)
        usage.take(update(["used": .integer(900), "size": .integer(1_000)]))
        usage.take(update(["size": .integer(0)]))
        #expect(usage.size == nil)
    }
}
