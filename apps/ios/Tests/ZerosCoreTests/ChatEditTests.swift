import Foundation
import Testing
@testable import ZerosCore

/// Renaming, closing and listing the chats of a workspace, and the links to them.
struct ChatEditTests {
    private func list(_ chats: [CloudJSONValue]) throws -> CloudChatListResult {
        let value: CloudJSONValue = .object(["chats": .array(chats), "chatDeletions": .array([])])
        return try JSONDecoder().decode(CloudChatListResult.self, from: JSONEncoder().encode(value))
    }

    private func body(_ edit: CloudChatEdit) throws -> String { String(decoding: try JSONEncoder().encode(edit), as: UTF8.self) }

    @Test func aNameIsSavedOnOneLineWithoutSpacesAroundIt() {
        #expect(CloudChatEdit.name("  Working   rows \n") == "Working rows")
        #expect(CloudChatEdit.name("Working\nrows") == "Working rows")
        #expect(CloudChatEdit.name("") == nil && CloudChatEdit.name(" \n\t") == nil)
    }

    @Test func aNameEndsWhereTheServerCuts() {
        #expect(CloudChatEdit.name(String(repeating: "a", count: 130))?.count == 120)
        // The server counts a smiley as two, and none is cut in half.
        let smileys = CloudChatEdit.name(String(repeating: "😀", count: 61))
        #expect(smileys == String(repeating: "😀", count: 60))
        #expect(CloudChatEdit.name("a" + String(repeating: "😀", count: 60))?.utf16.count == 119)
    }

    @Test func theServerGetsOnlyWhatChanges() throws {
        #expect(try body(.rename("Bottom bar")) == #"{"title":"Bottom bar"}"#)
        #expect(try body(.closed(true)) == #"{"archived":true}"#)
        #expect(try body(.closed(false)) == #"{"archived":false}"#)
    }

    @Test func openAndClosedChatsAreListedApartTheLastOneFirst() throws {
        let list = try list([
            ["id": "old", "title": "Old", "updatedAt": 1_000], ["id": "new", "title": "New", "updatedAt": 3_000],
            ["id": "same-b", "updatedAt": 2_000], ["id": "same-a", "updatedAt": 2_000],
            ["id": "closed", "archived": true, "updatedAt": 9_000], ["id": "terminal", "kind": "terminal", "updatedAt": 9_000],
            ["id": "made", "title": " ", "createdAt": 2_500], ["id": "undated"],
        ])
        #expect(list.chats(closed: false).map(\.id) == ["new", "made", "same-a", "same-b", "old", "undated"])
        #expect(list.chats(closed: true).map(\.id) == ["closed"])
        #expect(list.chats(closed: false).first == WorkspaceChat(id: "new", title: "New", date: Date(timeIntervalSince1970: 3)))
        #expect(list.chats(closed: false)[1].title == nil)
    }

    @Test func actualCloseDatesComeFirstAndReopeningKeepsTheLastMessageDate() throws {
        let chats = try list([
            ["id": "recent", "archived": true, "closedAt": 7_000, "updatedAt": 1_000],
            ["id": "old", "archived": true, "closedAt": 5_000, "updatedAt": 3_000],
            ["id": "legacy", "archived": true, "updatedAt": 9_000],
            ["id": "older", "archived": true, "updatedAt": 8_000],
        ])
        #expect(chats.chats(closed: true).map(\.id) == ["recent", "old", "legacy", "older"])
        let reopened = chats.applying(.closed(false), to: "recent", at: Date(timeIntervalSince1970: 10))
        #expect(reopened.chats(closed: false).first?.date == Date(timeIntervalSince1970: 1))
        #expect(reopened.chats.first?.fields["closedAt"] == nil)
    }

    @Test func aChangeShowsAtOnceAndCanBeTakenBack() throws {
        let before = try list([["id": "a", "title": "A", "updatedAt": 1_000, "model": "m"], ["id": "b", "title": "B", "updatedAt": 2_000]])
        let closed = before.applying(.closed(true), to: "a", at: Date(timeIntervalSince1970: 5))
        #expect(closed.chats(closed: false).map(\.id) == ["b"])
        #expect(closed.chats(closed: true) == [WorkspaceChat(id: "a", title: "A", isClosed: true, date: Date(timeIntervalSince1970: 1),
                                                             closedAt: Date(timeIntervalSince1970: 5))])
        #expect(closed.chats.first?.fields["model"] == "m")

        let renamed = before.applying(.rename("Z"), to: "a", at: Date(timeIntervalSince1970: 5))
        #expect(renamed.chats(closed: false).map(\.title) == ["B", "Z"], "A new name moves nothing")

        let first = try #require(before.chats.first)
        #expect(closed.restoring(first).chats(closed: false) == before.chats(closed: false))
    }

    // MARK: Finishes nobody has seen

    @Test func eachChatKeepsItsOwnFinish() {
        var unread = WorkspaceUnread()
        unread.observe(workspace: "w", chats: ["a": .working, "b": .waiting], onScreen: true, chat: "a")
        unread.observe(workspace: "w", chats: [:], onScreen: true, chat: "a")
        // The workspace is open, so its row on Home isn't unread, but the chat beside the one on screen is.
        #expect(!unread.contains("w") && !unread.contains("w", chat: "a") && unread.contains("w", chat: "b"))
        unread.read("w", chat: "b")
        #expect(!unread.contains("w", chat: "b"))
    }

    @Test func aChatAtWorkAgainAndOneThatWasStoppedAreNotDone() {
        var unread = WorkspaceUnread()
        unread.observe(workspace: "w", chats: ["a": .working, "b": .working], onScreen: false)
        unread.observe(workspace: "w", chats: ["b": .stopping], onScreen: false)
        #expect(unread.contains("w", chat: "a") && !unread.contains("w", chat: "b"))
        unread.observe(workspace: "w", chats: ["a": .working], onScreen: false)
        #expect(!unread.contains("w", chat: "a"))
    }

    @Test func aCopyFromBeforeThereWereChatsIsStillRead() throws {
        var old = WorkspaceUnread()
        old.observe(workspace: "w", chats: ["a": .working], onScreen: false)
        old.observe(workspace: "w", chats: [:], onScreen: false)
        guard case .object(var fields) = try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(old)) else {
            Issue.record("Not an object")
            return
        }
        #expect(fields.removeValue(forKey: "chats") != nil)
        let saved = try JSONDecoder().decode(WorkspaceUnread.self, from: JSONEncoder().encode(CloudJSONValue.object(fields)))
        #expect(saved.contains("w") && !saved.contains("w", chat: "a"))

        var now = WorkspaceUnread()
        now.observe(workspace: "w", chats: ["b": .working], onScreen: false)
        now.observe(workspace: "w", chats: [:], onScreen: false)
        now.restore(saved, heard: [:], onScreen: nil)
        #expect(now.contains("w") && now.contains("w", chat: "b"))
    }

    // MARK: Links

    @Test func aLinkIsTheMacsOwn() {
        let app = AppChannel.production.webApp
        #expect(ChatLink.url(app: app, organization: "Acme-Team", workspace: 12, chat: "0b1c-2d")?.absoluteString
            == "https://app.zeros.build/acme-team/w/12?session=0b1c-2d")
        #expect(ChatLink.url(app: AppChannel.alpha.webApp, organization: "acme", workspace: 1, chat: "a:b")?.absoluteString
            == "https://app-alpha.zeros.build/acme/w/1?session=a%3Ab")
    }

    @Test func thereIsNoLinkWhereItWouldLeadNowhere() {
        func link(_ organization: String?, _ workspace: Int?, _ chat: String = "a") -> URL? {
            ChatLink.url(app: AppChannel.production.webApp, organization: organization, workspace: workspace, chat: chat)
        }
        #expect(link("acme", 1) != nil)
        #expect(link(nil, 1) == nil && link("", 1) == nil && link("-acme", 1) == nil && link("ac me", 1) == nil)
        // Names the web app keeps for its own pages, the personal organization's among them.
        #expect(link("personal", 1) == nil && link("w", 1) == nil && link("API", 1) == nil)
        #expect(link("acme", nil) == nil && link("acme", 0) == nil && link("acme", 3_000_000_000) == nil)
        #expect(link("acme", 1, "") == nil && link("acme", 1, "a b") == nil && link("acme", 1, "a/b") == nil)
    }
}

/// Reading all of a chat for a copy.
struct WholeChatTests {
    private actor Server {
        var count: Int
        var asked: [Range<Int>] = []
        var failing: Set<Int> = []
        let revision = 1

        init(_ count: Int, failingAt failing: Set<Int> = []) { (self.count, self.failing) = (count, failing) }

        func shrink(to count: Int) { self.count = count }

        func range(_ request: CloudHistoryRequest) throws -> TranscriptRange {
            guard case let .range(_, from, to) = request else { throw URLError(.badURL) }
            asked.append(from..<to)
            if failing.contains(from) { throw URLError(.timedOut) }
            let bounds = min(from, count)..<min(to, count)
            return TranscriptRange(revision: revision, messageCount: count, indices: bounds, rows: bounds.map(row), historyState: nil)
        }
    }

    private static func row(_ index: Int) -> CloudIndexedMessage {
        CloudIndexedMessage(index: index, msgId: "m\(index)", kind: "text", payload: #"{"role":"user","text":"\#(index)"}"#, createdAt: index)
    }

    private func held(_ indices: Range<Int>, of count: Int) -> TranscriptSnapshot {
        TranscriptSnapshot(revision: 1, messageCount: count, rows: Dictionary(uniqueKeysWithValues: indices.map { ($0, Self.row($0)) }),
                           historyState: nil)
    }

    private func ids(_ range: Range<Int>) -> [String] { range.map { "m\($0)" } }

    @Test func whatThePhoneHoldsIsNotReadAgain() async throws {
        let server = Server(1_200)
        let chat = try await WholeChat.read("c", held: held(700..<1_200, of: 1_200)) { try await server.range($0) }
        #expect(chat.rows.map(\.msgId) == ids(0..<1_200) && !chat.isCut)
        #expect(await server.asked == [200..<700, 0..<200])
    }

    @Test func aChatHeldWholeNeedsNoNetwork() async throws {
        let chat = try await WholeChat.read("c", held: held(0..<3, of: 3)) { _ in throw URLError(.notConnectedToInternet) }
        #expect(chat.rows.map(\.msgId) == ids(0..<3) && !chat.isCut)
    }

    @Test func aGapInTheMiddleIsFilled() async throws {
        let server = Server(10)
        var rows = held(0..<4, of: 10).rows
        rows.merge(held(7..<10, of: 10).rows) { $1 }
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: 10, rows: rows, historyState: nil)
        let chat = try await WholeChat.read("c", held: snapshot) { try await server.range($0) }
        #expect(chat.rows.map(\.msgId) == ids(0..<10))
        #expect(await server.asked == [4..<7])
    }

    @Test func withNothingHeldTheServerSaysHowLongItIs() async throws {
        let server = Server(2)
        let chat = try await WholeChat.read("c", held: nil) { try await server.range($0) }
        #expect(chat.rows.map(\.msgId) == ids(0..<2))
        #expect(await server.asked == [0..<0, 0..<2])
        let empty = Server(0)
        #expect(try await WholeChat.read("c", held: nil) { try await empty.range($0) }.rows.isEmpty)
    }

    @Test func aReadThatBreaksOffLeavesTheNewestPart() async throws {
        let server = Server(900, failingAt: [0])
        let chat = try await WholeChat.read("c", held: nil, range: { request in
            // The first question only asks for the length.
            if request == .range(chatId: "c", fromIndex: 0, toIndex: 0) {
                return TranscriptRange(revision: 1, messageCount: 900, indices: 0..<0, rows: [], historyState: nil)
            }
            return try await server.range(request)
        })
        #expect(chat.isCut && chat.rows.map(\.msgId) == ids(400..<900))
        let text = ChatTranscript(chat, mode: .full, title: "Chat", at: Date(timeIntervalSince1970: 0))
        #expect(text.isCut && text.text.contains("\n---\n\n_… earlier messages omitted._\n\n"))

        await #expect(throws: URLError.self) {
            try await WholeChat.read("c", held: nil) { _ in throw URLError(.timedOut) }
        }
    }

    @Test func aChatThatGotShorterIsReadAnew() async throws {
        let server = Server(3)
        let chat = try await WholeChat.read("c", held: held(4..<8, of: 8)) { try await server.range($0) }
        #expect(chat.rows.map(\.msgId) == ids(0..<3) && !chat.isCut)
    }

    @Test func moreThanACopyHoldsIsLeftOut() async throws {
        let server = Server(50)
        let each = Self.row(10).payload.utf16.count
        let chat = try await WholeChat.read("c", held: nil, longest: each * 5) { try await server.range($0) }
        #expect(chat.isCut && chat.rows.map(\.msgId) == ids(45..<50))
    }
}
