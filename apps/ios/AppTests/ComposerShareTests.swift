import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct ComposerShareTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func chat(_ title: String, workspace: String = "iOS native redesign") -> SharedChat {
        SharedChat(key: ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                     workspaceID: workspace, chatID: title),
                   title: title, repository: "zeros", workspace: workspace, usedAt: now)
    }

    private func item(_ id: String, _ state: ComposerItem.State = .waiting) -> ComposerItem {
        ComposerItem(id: id, kind: .photo, name: id + ".png", detail: "1 MB", mimeType: "image/png", size: 1, file: id,
                     state: state)
    }

    @Test func theChatYouUsedLastIsChosen() {
        let share = ComposerShare(chats: [chat("Working rows"), chat("Bottom bar")])
        #expect(share.chosen == share.chats[0].id)
        #expect(ComposerShare(chats: []).chosen == nil)
    }

    @Test func theChatYouTappedInTheShareSheetIsChosen() {
        let chats = [chat("Working rows"), chat("Bottom bar")]
        #expect(ComposerShare(chats: chats, asked: chats[1].id).chosen == chats[1].id)
    }

    @Test func aChatThatIsGoneIsNeverReplacedByAnother() {
        let chats = [chat("Working rows"), chat("Bottom bar")]
        let share = ComposerShare(chats: chats, asked: "org/left/chat")
        share.add(words: "look")
        #expect(share.chosen == nil && !share.canSend && share.message(at: now) == nil)
        share.chosen = chats[1].id
        #expect(share.canSend)
        share.offer([chats[0]])
        #expect(share.chosen == nil && !share.canSend)
    }

    @Test func searchFindsAChatByItsNameOrItsWorkspace() {
        let chats = [chat("Working rows"), chat("Bottom bar"), chat("Notes", workspace: "Release")]
        let share = ComposerShare(chats: chats)
        #expect(share.found(" ") == share.chats)
        #expect(share.found("BOTTOM").map(\.title) == ["Bottom bar"])
        #expect(share.found("relea").map(\.title) == ["Notes"])
        #expect(share.found("nothing").isEmpty)
    }

    @Test func sendWaitsForAFileThatIsStillRead() {
        let share = ComposerShare(chats: [chat("Working rows")])
        #expect(!share.canSend)
        share.add(item("a", .preparing))
        share.add(words: "look")
        #expect(!share.canSend)
        #expect(share.update(item("a")))
        #expect(share.canSend)
        share.remove("a")
        #expect(!share.update(item("a")) && share.items.isEmpty)
    }

    @Test func whatCantGoStaysBehind() {
        let share = ComposerShare(chats: [chat("Working rows")])
        share.add(item("zip", .notAllowed))
        #expect(!share.canSend)
        share.add(item("photo"))
        #expect(share.message(at: now)?.items.map(\.id) == ["photo"])
    }

    @Test func aMessageHasTheChatYourWordsAndTheLink() throws {
        let share = ComposerShare(chats: [chat("Working rows"), chat("Bottom bar")])
        share.chosen = share.chats[1].id
        share.text = "read this"
        share.add(words: "https://example.com/loaders\n")
        share.add(words: " ")
        let message = try #require(share.message(at: now))
        #expect(message.text == "read this\nhttps://example.com/loaders")
        #expect(message.chat.chatID == "Bottom bar" && message.id == share.id && message.sharedAt == now)
    }
}
