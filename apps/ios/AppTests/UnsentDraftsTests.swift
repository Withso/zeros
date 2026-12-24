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

    @Test func spacesAloneAreNoMessage() async {
        let first = launch()
        first.keep(" \n", files: false, for: chat("a"))
        #expect(!first.contains("workspace") && first.unlisted(in: "Workspace", listed: []) == nil)
        await first.settled()
        let second = launch()
        await second.restore()
        #expect(second.text(chat("a")).isEmpty)
    }

    /// Words saved over a copy that couldn't be read would take those of the workspace's other chats with them.
    @Test func aFailedReadOfTheSavedCopyLosesNobodysWords() async {
        let first = launch()
        first.keep("Fix the menu", files: false, for: chat("a"))
        await first.settled()

        let flaky = FailsOnce("drafts", base: journal)
        let second = UnsentDrafts(copy: SavedCopy(journal: flaky, owner: owner))
        second.keep("Then", files: false, for: chat("b"))
        await second.settled()
        #expect(second.text(chat("b")) == "Then")
        second.keep("Then the row", files: false, for: chat("b"))
        await second.settled()

        let third = launch()
        await third.restore()
        #expect(third.text(chat("a")) == "Fix the menu" && third.text(chat("b")) == "Then the row")
    }

    @Test func accessThatEndedLeavesNothingBehind() async throws {
        let drafts = launch()
        drafts.keep("Fix the menu", files: false, for: chat("a"))
        drafts.keep("Fix the row", files: false, for: chat("a", in: "other"))
        await drafts.settled()
        drafts.forget("Workspace")
        #expect(drafts.workspaces == ["other"] && drafts.text(chat("a")).isEmpty)
        // Nor on disk, whatever a screen still open saves after it.
        try await journal.purge(owner.workspace("Workspace"))
        drafts.keep("Fix", files: false, for: chat("a"))
        await drafts.settled()
        let next = launch()
        await next.restore()
        #expect(next.workspaces == ["other"] && next.text(chat("a")).isEmpty)
    }
}

/// A journal whose first read of this name fails.
actor FailsOnce: SavedReadJournal {
    private let base: any SavedReadJournal
    private var failing: String?

    init(_ name: String, base: any SavedReadJournal) {
        failing = name
        self.base = base
    }

    private func check(_ name: String) throws {
        guard name == failing else { return }
        failing = nil
        throw CocoaError(.fileReadUnknown)
    }

    func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) async throws -> SavedRead? {
        try check(name)
        return try await base.savedRead(name, in: scope, of: account)
    }

    func savedReads(_ name: String, inWorkspacesOf organizationID: String,
                    of account: ChatCacheKey.Account) async throws -> [String: SavedRead] {
        try check(name)
        return try await base.savedReads(name, inWorkspacesOf: organizationID, of: account)
    }

    func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) async throws {
        try await base.save(changes, of: account, at: date)
    }
}
