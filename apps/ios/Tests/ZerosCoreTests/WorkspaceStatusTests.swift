import Testing
@testable import ZerosCore

struct WorkspaceStatusTests {
    @Test func failuresAndQuestionsNeedYouAheadOfWork() {
        #expect(WorkspaceAgentStatus.of(machineFailed: true, setupFailed: false, live: [.working], unread: false) == .needsYou)
        #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: true, live: [.working], unread: false) == .needsYou)
        #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: false, live: [.working, .waiting], unread: false) == .needsYou)
    }

    @Test func aWorkingChatOutranksAnUnreadFinish() {
        #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: false, live: [.idle, .working], unread: true) == .working)
        #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: false, live: [.idle], unread: true) == .needsYou)
    }

    @Test func onlyTheMacsWorkingTurnCountsAsWorking() {
        for state in [AccountStreamLiveState.idle, .queued, .stopping, .failed] {
            #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: false, live: [state], unread: false) == .idle)
        }
        #expect(WorkspaceAgentStatus.of(machineFailed: false, setupFailed: false, live: [], unread: false) == .idle)
    }

    @Test func unreadStartsWhenWorkEndsOffScreenAndClearsWhenOpened() {
        var unread = WorkspaceUnread()
        unread.observe(workspace: "a", working: true, onScreen: false)
        #expect(!unread.contains("a"))
        unread.observe(workspace: "a", working: false, onScreen: false)
        #expect(unread.contains("a"))
        unread.read("a")
        #expect(!unread.contains("a"))

        unread.observe(workspace: "b", working: true, onScreen: true)
        unread.observe(workspace: "b", working: false, onScreen: true)
        #expect(!unread.contains("b"))

        // A first report that is already idle says nothing about a finish.
        unread.observe(workspace: "c", working: false, onScreen: false)
        #expect(!unread.contains("c"))
    }

    @Test func listsCountOnlyTheirOwnStatus() {
        let statuses: [WorkspaceAgentStatus] = [.needsYou, .working, .working, .idle]
        #expect(WorkspaceSmartList.all.count(statuses) == 4)
        #expect(WorkspaceSmartList.needsYou.count(statuses) == 1)
        #expect(WorkspaceSmartList.working.count(statuses) == 2)
        #expect(WorkspaceSmartList.idle.count(statuses) == 1)
    }
}
