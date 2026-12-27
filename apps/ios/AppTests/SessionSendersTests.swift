import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Whose message it is, in a workspace that several people write in.
@MainActor
struct SessionSendersTests {
    private actor Script: SessionSenderReads {
        var asked: [[String]] = []
        var listed = 0
        var fails = false
        let people: [String: String]
        init(_ people: [String: String]) { self.people = people }

        func fail(_ fails: Bool) { self.fails = fails }

        func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String] {
            asked.append(messages)
            if fails { throw ShellError.missingFixture }
            return people.filter { messages.contains($0.key) }
        }

        func memberNames(_ owner: OrganizationKey) async throws -> [String: String] {
            listed += 1
            return ["me": "You", "maya-id": "Maya"]
        }
    }

    private let key = ChatCacheKey(workspace: .init(account: .init(environment: "test", accountID: "me"), organizationID: "org", workspaceID: "w"), chatID: "c")

    @Test("23: only a teammate’s message has a name") func names() async {
        let script = Script(["a": "me", "b": "maya-id", "c": "gone"])
        let book = SessionSenderBook(key: key, reads: script)
        #expect(await book.look(up: ["a", "b", "c", "d"]) == ["b": "Maya", "c": "Former member"])
        // Each message is asked for once.
        #expect(await book.look(up: ["a", "b", "c", "d"]) == nil)
        #expect(await script.asked == [["a", "b", "c", "d"]])
        #expect(await script.listed == 1)
    }

    @Test func yourOwnMessagesNeedNoListOfPeople() async {
        let script = Script(["a": "me"])
        #expect(await SessionSenderBook(key: key, reads: script).look(up: ["a"]) == nil)
        #expect(await script.listed == 0)
    }

    @Test func whatFailedIsAskedAgainLater() async {
        let script = Script(["b": "maya-id"])
        var time = Date(timeIntervalSince1970: 0)
        let book = SessionSenderBook(key: key, reads: script) { time }
        await script.fail(true)
        #expect(await book.look(up: ["b"]) == nil)
        await script.fail(false)
        #expect(await book.look(up: ["b"]) == nil)
        time += SessionSenderBook.rest
        #expect(await book.look(up: ["b"]) == ["b": "Maya"])
        #expect(await script.asked.count == 2)
    }

    @Test func manyMessagesAreAskedForInParts() async {
        let script = Script([:])
        _ = await SessionSenderBook(key: key, reads: script).look(up: (0..<450).map(String.init))
        #expect(await script.asked.map(\.count) == [200, 200, 50])
    }

    @Test func theWireShapes() throws {
        let body = try JSONEncoder().encode(SessionSendersRequest(chatID: "c", messages: ["a"]))
        let sent = try JSONDecoder().decode(CloudJSONValue.self, from: body)
        #expect(sent == ["op": "messages.senders", "params": ["chatId": "c", "userMessageIds": ["a"]]])
        let answer = try JSONDecoder().decode(CloudHistoryReply<SessionSendersAnswer>.self,
                                              from: Data(#"{"result":{"senders":{"a":{"userId":"u"},"b":null}}}"#.utf8))
        #expect(answer.result.senders.compactMapValues { $0?.userId } == ["a": "u"])
        let list = try JSONDecoder().decode(SessionMemberList.self, from: Data("""
            {"members":[{"id":"1","email":"m@example.invalid","display_name":" Maya ","role":"member"},{"id":"2","email":"dev@example.invalid","display_name":null}],"seats":{}}
            """.utf8))
        #expect(list.names == ["1": "Maya", "2": "dev"])
    }
}
