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
        // Opened before the workspace's chats are read: it may well have messages.
        #expect(state { $0.isListed = false; $0.hasList = false } == .loading)
        #expect(state { $0.isListed = false; $0.hasList = false; $0.missed = true } == .failed)
        // A listed chat isn't only what you just sent.
        #expect(state { $0.outgoing = 1 } == .loading)
    }

    /// Moving a message to another agent can finish the send and list the chat before navigation gets there.
    @MainActor @Test func aNewlyListedChatKeepsItsFirstMessageUntilHistoryTakesOver() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.load()
        let workspace = scope.key.workspace(FixtureTransport.writableID)
        await scope.workspaces.openWorkspace(workspace)
        let key = try #require(scope.workspaces.startSession(in: workspace, fresh: true))
        let store = try #require(scope.chats.store(for: key))
        let notice = StartNotice(chatID: key.chatID, unreadable: 2)
        try await store.saveStart(notice)
        let options = SendOptions(agent: .codex, model: "gpt-5.5")
        try await store.sender.send("Check the examples", options: options)
        await store.sender.posting?.value
        await store.summaryLookup?.value

        let model = SessionModel(store: store, scope: scope)
        let id = try #require(store.sender.queue.delivered?.id)
        #expect(model.isListed && store.transcript.value == nil)
        #expect(SessionOutgoing.messages(model).map(\.id) == [id])
        #expect(model.startNoticeLine(for: id) == notice.line)
        #expect(SessionTimelineState.current(model) == .chat)

        await WorkspaceReads().open(.chat(key), in: scope, live: false)
        let following = Task { await model.chat.follow(model) }
        defer { following.cancel() }
        try await sessionWait { model.chat.page != nil }
        #expect(SessionTimelineState.current(model) == .chat)
        #expect(model.chat.page?.items.map(\.id) == [id])
        #expect(SessionOutgoing.messages(model).isEmpty)
        #expect(model.startNoticeLine(for: id) == notice.line)

        await store.sender.receiptsChanged()
        try await store.sender.send("Check the build", options: options)
        await store.sender.posting?.value
        let later = try #require(store.sender.queue.delivered?.id)
        #expect(later != id)
        #expect(model.startNoticeLine(for: later) == nil)
        #expect(model.startNoticeLine(for: id) == notice.line)
    }

    /// The server lists a chat as soon as it takes the first message, before any of its rows, and the agent may have
    /// written some by the time they are read.
    @MainActor @Test func aNewChatShowsItsFirstMessageFromSendOn() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let scope = try #require(app.session.scope)
        let options = SendOptions(agent: .claude, model: "opus")
        func summary(_ messages: Int) throws -> CloudChatSummary {
            try JSONDecoder().decode(CloudChatSummary.self, from: Data(
                #"{"id":"chat","agentId":"claude","historyCache":{"revision":\#(messages),"messageCount":\#(messages)}}"#.utf8))
        }
        let listing = Listing()
        let server = SessionTestServer()
        func chat() -> ChatStore {
            ChatStore(key: SessionTestServer.key, cache: SessionTestJournal(), transport: server, metadata: { _ in listing.summary })
        }

        let new = chat(), model = SessionModel(store: new, scope: scope)
        try await new.sender.send("Check the examples", options: options)
        await new.sender.posting?.value
        await new.summaryLookup?.value
        #expect(new.transcript.value == nil)
        #expect(SessionTimelineState.current(model) == .chat)
        for messages in [0, 1, 4] {
            listing.summary = try summary(messages)
            #expect(SessionTimelineState.current(model) == .chat, "listed with \(messages) messages")
        }
        #expect(!model.isBehind)
        // Its first page doesn't come: the message stays, and the line under the title says that there is more.
        await server.loseNextOpening()
        await new.open()
        #expect(new.transcript.missed && new.transcript.value == nil)
        #expect(SessionTimelineState.current(model) == .chat && model.isBehind)

        // In an older chat the message waits for what stands above it.
        let old = chat(), older = SessionModel(store: old, scope: scope)
        try await old.sender.send("Check the build", options: options)
        await old.sender.posting?.value
        #expect(!SessionOutgoing.messages(older).isEmpty)
        #expect(SessionTimelineState.current(older) == .loading)
        await server.loseNextOpening()
        await old.open()
        #expect(SessionTimelineState.current(older) == .failed && !older.isBehind, "The page says it itself")
    }

    @MainActor private final class Listing { var summary: CloudChatSummary? }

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
        let rows = SessionTimelineRow.all([words("earlier", isAnswer: true), words("between", isAnswer: false), words("answer", isAnswer: true)],
                                          turns: ["q": SessionTurn(agent: "claude")], outgoing: [], stopped: ["answer": "Stopped by you"])
        #expect(rows.map(\.turn?.agent) == ["claude", nil, "claude"])
        #expect(rows.map(\.showsFooter) == [false, false, true])
        #expect(rows.map(\.stopped) == [nil, nil, "Stopped by you"])
    }

    @Test func helpersOverTheMessageFieldDontStandInTheChatToo() {
        func helper(_ id: String) -> SessionHelper {
            SessionHelper(id: id, name: id, task: nil, state: .running, line: nil, startedAt: nil, endedAt: nil, inBackground: true,
                          taskID: nil, items: [], live: nil)
        }
        let items: [SessionItem] = [.message(message("q")), .helpers(SessionHelpers(id: "card", helpers: [helper("mac"), helper("web")]))]
        func shown(_ above: Set<String>) -> [String] {
            SessionTimelineRow.all(items, outgoing: [], above: above).flatMap { row -> [String] in
                if case .helpers(let card) = row.item { [row.id] + card.helpers.map(\.id) } else { [row.id] }
            }
        }
        #expect(shown([]) == ["q", "helpers-card", "mac", "web"])
        #expect(shown(["mac"]) == ["q", "helpers-card", "web"])
        #expect(shown(["mac", "web", "other"]) == ["q"])
    }

    // MARK: Its end

    /// A screen of 800 points: 100 under Apple's bar, and the message field with what stands over it. `top`: how much of
    /// the chat is above the screen.
    private func end(_ top: CGFloat, content: CGFloat, field: CGFloat = 100) -> SessionTimelineEnd {
        SessionTimelineEnd(seen: top + 700 - field, content: content, room: 700 - field, below: field)
    }

    @Test func anInsetChangeFollowsOnlyWhenReadingTheEnd() {
        let previous = end(400, content: 1000)
        for height: CGFloat in [154, 330, 450] {
            let next = end(400, content: 1000, field: height)
            #expect(next.step(from: previous, wasAtEnd: true, isHeld: true) == .follow)
            #expect(next.step(from: previous, wasAtEnd: false, isHeld: true) == .at(false))
            #expect(next.step(from: previous, wasAtEnd: true, isHeld: false) == .at(false))
        }
    }

    @Test func theEndIsOverTheMessageField() {
        #expect(end(1_400, content: 2_000).isNear)
        #expect(end(1_390, content: 2_000).isNear)
        #expect(!end(1_300, content: 2_000).isNear)
        // A chat only a little longer than its room has an end to go back to, too.
        #expect(!end(0, content: 640).isNear && end(40, content: 640).isNear)
        #expect(!end(0, content: 600).needsScroll && end(0, content: 601).needsScroll)
    }

    @Test func wordsAndAHigherFieldPushTheEndAwayButScrollingDoesNot() {
        let before = end(1_400, content: 2_000)
        #expect(end(1_400, content: 2_040).wasPushedAway(from: before))
        #expect(end(1_400, content: 2_000, field: 400).wasPushedAway(from: before))
        #expect(!end(1_200, content: 2_000).wasPushedAway(from: before))
        // Still in sight, or shorter now: nothing to follow.
        #expect(!end(1_400, content: 2_010).wasPushedAway(from: before))
        #expect(!end(1_000, content: 1_900).wasPushedAway(from: before))
        // A card that takes a little room from a chat that just fitted: its last line would be half behind the card.
        #expect(end(0, content: 590, field: 110).wasPushedAway(from: end(0, content: 590)) == false)
        #expect(end(0, content: 590, field: 120).wasPushedAway(from: end(0, content: 590)))
        #expect(!end(10, content: 590, field: 120).wasPushedAway(from: end(0, content: 590)))
    }

    /// Goes through places of the end as the chat does. `F`: it follows its end, which the next place shows. `E`: at its
    /// end, `-`: not there, and the arrow back stands over the field.
    private func walk(_ ends: [SessionTimelineEnd], byHand: Bool = false) -> String {
        var atEnd = true, said = ""
        for (place, end) in ends.enumerated() {
            switch end.step(from: place == 0 ? nil : ends[place - 1], wasAtEnd: atEnd, isHeld: !byHand) {
            case .follow: said += "F"
            case .at(let now):
                atEnd = now
                said += now ? "E" : "-"
            }
        }
        return said
    }

    /// A scroll that a layout asks for leads to the next layout. Without an end to that the app froze.
    @MainActor @Test func aLayoutScrollsOnlyAFewTimesInOneMoment() async {
        let limit = SessionScrollLimit()
        var count = 0
        for _ in 0..<1_000 where limit.allows() { count += 1 }
        #expect(count == SessionScrollLimit.most)
        // Its turn came before this one's, so a new moment begins.
        await Task {}.value
        let again = limit.allows()
        #expect(again)
    }

    /// What iOS 26.5 reported, step by step, when the keyboard came and when a card came over it: first the room gets lower,
    /// and a moment later the scroll view keeps more free under its end. The chat follows both times, or the end stays
    /// behind the card.
    @Test func theEndIsFollowedAsTheKeyboardAndACardReallyCome() {
        func end(_ offset: CGFloat, content: CGFloat, room: CGFloat, below: CGFloat) -> SessionTimelineEnd {
            SessionTimelineEnd(seen: offset + 120 + room, content: content, room: room, below: below)
        }
        #expect(walk([end(-120, content: 376.7, room: 606, below: 148), end(-120, content: 376.7, room: 284, below: 148),
                      end(-120, content: 376.7, room: 284, below: 470), end(-27.3, content: 376.7, room: 284, below: 470)]) == "EFFE")
        #expect(walk([end(442, content: 840, room: 278, below: 476), end(442, content: 840, room: 209, below: 476),
                      end(442, content: 840, room: 209, below: 545), end(511, content: 840, room: 209, below: 545)]) == "EFFE")
    }

    @Test func onlyAChatLongerThanItsRoomSaysWhenItBegan() {
        func above(_ rows: CGFloat, _ isLong: Bool? = nil, start: CGFloat = 50) -> CGFloat {
            SessionStartLayout.above(start: start, rows: rows, room: 600, gap: 16, isLong: isLong)
        }
        #expect(above(590) == 0 && above(610) == 66)
        #expect(above(590, true) == 66, "One that was long keeps it")
        #expect(above(610, false) == 0, "One that fits doesn't get it while the keyboard is up")
        #expect(above(610, start: 0) == 0, "Without a start nothing is kept free")
    }

    @Test func theArrowBackComesAndGoesWithTheEnd() {
        // Two screens long: up, back down, and a jump to the end.
        #expect(walk([end(600, content: 1_200), end(500, content: 1_200), end(200, content: 1_200), end(590, content: 1_200)], byHand: true) == "E--E")
        // Shorter than the screen, also while it is pulled down, and when it comes back from a helper's page.
        #expect(walk([end(0, content: 300), end(-80, content: 300), end(0, content: 300)], byHand: true) == "EEE")
        // The card over the field is folded: more room, and the end is in sight as before.
        #expect(walk([end(700, content: 1_100, field: 300), end(500, content: 1_100, field: 100)]) == "EE")
    }

    @Test func theChatGoesAlongWithItsEnd() {
        // The keyboard comes, and the chat follows. Your own new message does the same.
        #expect(walk([end(1_400, content: 2_000), end(1_400, content: 2_000, field: 440), end(1_740, content: 2_000, field: 440)]) == "EFE")
        #expect(walk([end(1_400, content: 2_000), end(1_400, content: 2_080), end(1_480, content: 2_080)]) == "EFE")
        // A chat that fits goes up as well when the keyboard or the photos leave less room than it needs, and down again.
        #expect(walk([end(0, content: 430), end(0, content: 430, field: 440), end(170, content: 430, field: 440),
                      end(170, content: 430), end(0, content: 430)]) == "EFEEE")
        // Under your finger it stays where you hold it.
        #expect(walk([end(1_400, content: 2_000), end(1_400, content: 2_080), end(1_300, content: 2_080)], byHand: true) == "E--")
    }
}
