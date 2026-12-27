import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Which chat a workspace opens on, from Home and from a link.
@MainActor struct SessionOpeningTests {
    private func chats(_ rows: String) throws -> [CloudChatSummary] {
        try JSONDecoder().decode([CloudChatSummary].self, from: Data(rows.utf8))
    }

    @Test func theChatThatChangedLastOpens() throws {
        let list = try chats(#"[{"id":"old","updatedAt":10},{"id":"new","updatedAt":30},{"id":"made","createdAt":20}]"#)
        #expect(SessionOpening.chat(of: list, waiting: [], last: nil) == "new")
    }

    @Test func theOneYouLookedAtLastWins() throws {
        let list = try chats(#"[{"id":"old","updatedAt":10},{"id":"new","updatedAt":30}]"#)
        #expect(SessionOpening.chat(of: list, waiting: [], last: "old") == "old")
        #expect(SessionOpening.chat(of: list, waiting: [], last: "deleted") == "new")
    }

    @Test func aChatThatWaitsForYouComesBeforeBoth() throws {
        let list = try chats(#"[{"id":"asks","updatedAt":10},{"id":"new","updatedAt":30},{"id":"asked","updatedAt":5}]"#)
        #expect(SessionOpening.chat(of: list, waiting: ["asked", "asks"], last: "new") == "asks")
    }

    @Test func aClosedChatOpensOnlyWhenThereIsNoOther() throws {
        let list = try chats(#"[{"id":"open","updatedAt":10},{"id":"closed","updatedAt":30,"archived":true}]"#)
        #expect(SessionOpening.chat(of: list, waiting: ["closed"], last: "closed") == "open")
        #expect(SessionOpening.chat(of: Array(list.dropFirst()), waiting: [], last: nil) == "closed")
    }

    @Test func aWorkspaceWithoutChatsHasNone() {
        #expect(SessionOpening.chat(of: [], waiting: [], last: "gone") == nil)
    }
}
