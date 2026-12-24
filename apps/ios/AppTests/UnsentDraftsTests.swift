import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Messages started here and not sent: they outlive the chat's store and the launch, and mark their workspace on Home.
@MainActor struct UnsentDraftsTests {
    private let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
    private let journal = GRDBChatCache.inMemory()

    private func chat(_ id: String, in workspace: String = "Workspace") -> ChatCacheKey {
        ChatCacheKey(workspace: owner.workspace(workspace), chatID: id)
    }

    private func launch() -> UnsentDrafts { UnsentDrafts(copy: SavedCopy(journal: journal, owner: owner)) }

    @Test func aMessageNotSentIsThereAfterARelaunchAndGoesOnceSent() async {
        let first = launch()
        for text in ["F", "Fi", "Fix the menu"] { first.keep(text, files: false, for: chat("a")) }
        first.keep("Then the row", files: false, for: chat("b"))
        #expect(first.contains("workspace") && first.text(chat("a")) == "Fix the menu")
        await first.settled()

        let second = launch()
        await second.restore()
        #expect(second.contains("workspace"))
        #expect(second.text(chat("a")) == "Fix the menu" && second.text(chat("b")) == "Then the row")
        second.keep("", files: false, for: chat("a"))
        #expect(second.contains("workspace"))
        second.keep("", files: false, for: chat("b"))
        #expect(!second.contains("workspace"))
        await second.settled()

        let third = launch()
        await third.restore()
        #expect(third.workspaces.isEmpty && third.text(chat("a")).isEmpty)
    }

    @Test func whatIsTypedBeforeTheSavedCopyIsReadStays() async {
        let first = launch()
        first.keep("Old words", files: false, for: chat("a"))
        first.keep("Other words", files: false, for: chat("b"))
        await first.settled()

        let second = launch()
        second.keep("New words", files: false, for: chat("a"))
        second.keep("x", files: false, for: chat("b"))
        second.keep("", files: false, for: chat("b"))
        await second.settled()
        #expect(second.text(chat("a")) == "New words" && second.text(chat("b")).isEmpty)

        let third = launch()
        await third.restore()
        #expect(third.text(chat("a")) == "New words" && third.text(chat("b")).isEmpty)
    }

    @Test func photosAndFilesCountOnlyWhileTheAppRuns() async {
        let first = launch()
        first.keep("", files: true, for: chat("a"))
        #expect(first.contains("workspace"))
        await first.settled()
        let second = launch()
        await second.restore()
        #expect(!second.contains("workspace"))
        first.keep("", files: false, for: chat("a"))
        #expect(!first.contains("workspace"))
    }

    @Test func aSessionNoListNamesIsFoundAgainByItsWords() async {
        let drafts = launch()
        drafts.keep("In a listed session", files: false, for: chat("a"))
        #expect(drafts.unlisted(in: "Workspace", listed: ["a"]) == nil)
        drafts.keep("In a new session", files: false, for: chat("b"))
        #expect(drafts.unlisted(in: "Workspace", listed: ["a"]) == "b")
        #expect(drafts.unlisted(in: "Other", listed: []) == nil)
    }

    @Test func accessThatEndedLeavesNothingBehind() async {
        let drafts = launch()
        drafts.keep("Fix the menu", files: false, for: chat("a"))
        drafts.keep("Fix the row", files: false, for: chat("a", in: "other"))
        drafts.forget("Workspace")
        #expect(drafts.workspaces == ["other"] && drafts.text(chat("a")).isEmpty)
    }
}
