import Foundation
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
        unread.observe(workspace: "a", chats: ["1": .working], onScreen: false)
        #expect(!unread.contains("a"))
        unread.observe(workspace: "a", chats: [:], onScreen: false)
        #expect(unread.contains("a"))
        unread.read("a")
        #expect(!unread.contains("a"))

        unread.observe(workspace: "b", chats: ["1": .working], onScreen: true)
        unread.observe(workspace: "b", chats: [:], onScreen: true)
        #expect(!unread.contains("b"))

        // A first report that is already idle says nothing about a finish.
        unread.observe(workspace: "c", chats: [:], onScreen: false)
        #expect(!unread.contains("c"))
    }

    @Test func onlyAFinishCountsAsUnread() {
        func after(_ states: [AccountStreamLiveState?]) -> Bool {
            var unread = WorkspaceUnread()
            for state in states { unread.observe(workspace: "a", chats: state.map { ["1": $0] } ?? [:], onScreen: false) }
            return unread.contains("a")
        }
        #expect(after([.working, nil]) && after([.working, .waiting, nil]) && after([.working, .queued, nil]))
        // Stopped, parked on you, more waiting behind it, or never started.
        #expect(!after([.working, .stopping, nil]) && !after([.working, .waiting]) && !after([.working, .queued]))
        #expect(!after([.queued, nil]))
        // A finish nobody saw stays unread, whatever comes after it.
        #expect(after([.working, nil, .working]) && after([.working, nil, .working, .stopping, nil]))
    }

    @Test func oneAgentsFinishStaysUnreadWhileAnotherWorksOn() {
        var unread = WorkspaceUnread()
        unread.observe(workspace: "a", chats: ["1": .working, "2": .working], onScreen: false)
        unread.observe(workspace: "a", chats: ["2": .working], onScreen: false)
        #expect(unread.contains("a"))
        unread.observe(workspace: "a", chats: ["2": .stopping], onScreen: false)
        #expect(unread.contains("a"))
    }

    @Test func whatAnEarlierLaunchKeptJoinsWhatThisOneHeard() throws {
        var saved = WorkspaceUnread()
        for id in ["ended", "goesOn", "open"] { saved.observe(workspace: id, chats: ["1": .working], onScreen: false) }
        saved.observe(workspace: "earlier", chats: ["1": .working], onScreen: false)
        saved.observe(workspace: "earlier", chats: [:], onScreen: false)
        saved = try JSONDecoder().decode(WorkspaceUnread.self, from: JSONEncoder().encode(saved))

        var unread = WorkspaceUnread()
        unread.observe(workspace: "now", chats: ["1": .working], onScreen: false)
        unread.observe(workspace: "now", chats: [:], onScreen: false)
        unread.restore(saved, heard: ["ended": [:], "goesOn": ["1": .working], "open": [:], "now": [:]], onScreen: "open")
        #expect(["ended", "earlier", "now"].allSatisfy { unread.contains($0) })
        #expect(!unread.contains("goesOn") && !unread.contains("open"))
    }

    @Test func unreadKeepsTheMostRecentFinishes() {
        var unread = WorkspaceUnread()
        for index in 0...WorkspaceUnread.limit {
            unread.observe(workspace: "\(index)", chats: ["1": .working], onScreen: false)
            unread.observe(workspace: "\(index)", chats: [:], onScreen: false)
        }
        #expect(!unread.contains("0") && unread.contains("1") && unread.contains("\(WorkspaceUnread.limit)"))
    }
}
