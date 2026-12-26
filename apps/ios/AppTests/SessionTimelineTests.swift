import CoreGraphics
import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What stands in the place of a chat, its rows, and where its end is.
struct SessionTimelineTests {
    private func state(_ change: (inout SessionTimelineState.Facts) -> Void) -> SessionTimelineState {
        var facts = SessionTimelineState.Facts()
        change(&facts)
        return SessionTimelineState(facts)
    }

    // MARK: Its states

    @Test func aFirstReadLoadsAndSaysWhenItFails() {
        #expect(state { _ in } == .loading)
        #expect(state { $0.missed = true } == .failed)
        #expect(state { $0.online = false } == .offline)
        #expect(state { $0.online = false; $0.missed = true } == .offline)
        // Read, and its page is still worked out: no words about the network, whatever it is like now.
        #expect(state { $0.isRead = true; $0.online = false } == .loading)
    }

    @Test func aSavedChatStaysWhateverTheNetworkDoes() {
        #expect(state { $0.items = 3; $0.isRead = true; $0.missed = true; $0.online = false } == .chat)
        #expect(state { $0.items = 0; $0.isRead = true } == .empty)
    }

    @Test func aNewChatIsEmptyUntilYouWrite() {
        #expect(state { $0.isListed = false } == .empty)
        #expect(state { $0.isListed = false; $0.outgoing = 1 } == .chat)
        // The server has it, and this iPhone doesn't list it yet.
        #expect(state { $0.isListed = false; $0.isCreated = true } == .loading)
        #expect(state { $0.isListed = false; $0.isCreated = true; $0.missed = true } == .failed)
        // A listed chat isn't only what you just sent.
        #expect(state { $0.outgoing = 1 } == .loading)
    }

    @Test func aDeletedChatIsGoneWithItsCopy() {
        let gone = state { $0.isListed = false; $0.isDeleted = true; $0.items = 4; $0.isRead = true }
        #expect(gone == .gone && gone.isQuiet)
        let quiet = [SessionTimelineState.loading, .failed, .offline, .gone, .empty, .chat].filter { $0.isQuiet }
        #expect(quiet == [.failed, .offline, .gone])
    }

    // MARK: Its rows

    private func message(_ id: String, _ files: [SessionAttachment] = []) -> SessionMessage {
        SessionMessage(id: id, text: "text of \(id)", attachments: files, sentAt: 1, canEdit: true)
    }

    private func photo(_ thumbnail: String?) -> SessionAttachment {
        SessionAttachment(id: "photo", name: "home.png", mimeType: "image/png", isImage: true, bytes: 4, path: nil, thumbnail: thumbnail)
    }

    @Test func aMessageOnItsWayStandsLastAndKeepsItsPlace() {
        let answer = SessionItem.words(SessionWords(id: "a", text: "Yes", blocks: [], turn: "q", isAnswer: true, isWriting: false))
        let outgoing = [OutgoingMessage(id: "new", text: "go on", sending: true)]
        let rows = SessionTimelineRow.all([.message(message("q")), answer], outgoing: outgoing)
        #expect(rows.map(\.id) == ["q", "a", "new"])
        #expect(rows.map(\.isOnItsWay) == [false, false, true])
        // The chat has it now: one bubble, under the same id.
        let arrived = SessionTimelineRow.all([.message(message("q")), answer, .message(message("new"))], outgoing: outgoing)
        #expect(arrived.map(\.id) == ["q", "a", "new"] && arrived.last?.isOnItsWay == false)
    }

    @Test func aPhotoYouSentStaysInSight() {
        let sent = ["new": [photo("data:image/png;base64,AAAA")]]
        let onItsWay = SessionTimelineRow.all([], outgoing: [OutgoingMessage(id: "new", text: "", sending: true)], files: sent)
        guard case .message(let first)? = onItsWay.first?.item else { Issue.record("No message"); return }
        #expect(first.attachments.first?.thumbnail != nil)
        let arrived = SessionTimelineRow.all([.message(message("new", [photo(nil)]))], outgoing: [], files: sent)
        guard case .message(let second)? = arrived.first?.item else { Issue.record("No message"); return }
        #expect(second.attachments.first?.thumbnail == "data:image/png;base64,AAAA" && second.canEdit)
    }

    @Test func onlyAnAnswerKnowsWhatItsTurnTook() {
        func words(_ id: String, isAnswer: Bool) -> SessionItem {
            .words(SessionWords(id: id, text: "", blocks: [], turn: "q", isAnswer: isAnswer, isWriting: false))
        }
        let rows = SessionTimelineRow.all([words("between", isAnswer: false), words("answer", isAnswer: true)],
                                          turns: ["q": SessionTurn(agent: "claude")], outgoing: [], stopped: ["answer": "Stopped by you"])
        #expect(rows.map(\.turn?.agent) == [nil, "claude"])
        #expect(rows.map(\.stopped) == [nil, "Stopped by you"])
    }

    // MARK: Its end

    /// A screen of 800 points: 100 under Apple's bar, and the message field with what stands over it.
    private func end(_ offset: CGFloat, content: CGFloat, field: CGFloat = 100) -> SessionTimelineEnd {
        SessionTimelineEnd(offset: offset, content: content, container: 800, top: 100, bottom: field)
    }

    @Test func theEndIsOverTheMessageField() {
        #expect(end(1_300, content: 2_000).isNear)
        #expect(end(1_290, content: 2_000).isNear)
        #expect(!end(1_200, content: 2_000).isNear)
        #expect(!end(-100, content: 500).needsScroll && end(-100, content: 700).needsScroll)
    }

    @Test func wordsAndAHigherFieldPushTheEndAwayButScrollingDoesNot() {
        let before = end(1_300, content: 2_000)
        #expect(end(1_300, content: 2_040).wasPushedAway(from: before))
        #expect(end(1_300, content: 2_000, field: 400).wasPushedAway(from: before))
        #expect(!end(1_100, content: 2_000).wasPushedAway(from: before))
        // Still in sight, or shorter now: nothing to follow.
        #expect(!end(1_300, content: 2_010).wasPushedAway(from: before))
        #expect(!end(900, content: 1_900).wasPushedAway(from: before))
    }
}
