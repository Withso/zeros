import SwiftUI
import Testing
@testable import Zeros

@MainActor struct SessionDockTests {
    private func plan(_ shown: Set<SessionDockPlan.Slot>, writing: Bool = false) -> [String] {
        SessionDockPlan(shown: shown, writing: writing).items.map { "\($0.slot) \($0.form)" }
    }

    @Test func nothingStandsThereWithoutAReason() {
        #expect(plan([]).isEmpty)
    }

    @Test func oneCardStandsAlone() {
        #expect(plan([.queue, .ask]) == ["ask full"])
        #expect(plan(Set(SessionDockPlan.Slot.allCases)) == ["ask full"])
        #expect(plan([.error, .background, .queue, .pullRequest, .wake]) == ["error full"])
        #expect(plan([.ask, .queue], writing: true) == ["ask small"])
        #expect(plan([.error, .wake], writing: true) == ["error full"])
    }

    @Test func onlyTwoPillsInPriorityOrder() {
        let order: [SessionDockPlan.Slot] = [.background, .queue, .setup, .limit, .wake, .pullRequest]
        for mask in 0..<(1 << order.count) {
            let slots = order.indices.filter { mask & (1 << $0) != 0 }.map { order[$0] }
            #expect(plan(Set(slots)) == slots.prefix(2).map { "\($0) full" })
            #expect(plan(Set(slots), writing: true) == (slots.contains(.queue) ? ["queue full"] : []))
        }
    }

    @Test func aBlockInterruptsAnOpenListAndPrecedesToolSignIn() {
        let shown: Set<SessionDockPlan.Slot> = [.background, .error, .queue, .setup, .wake]
        func first(_ priority: SessionDockPlan.Slot?, waiting: Bool = true) -> [SessionDockPlan.Slot] {
            SessionDockPlan(shown: shown, writing: false, waiting: waiting, errorIsHint: true,
                            failure: priority, opened: .background).items.map(\.slot)
        }
        #expect(first(.setup) == [.setup])
        #expect(first(.wake) == [.wake])
        #expect(first(nil) == [.queue])
        #expect(first(nil, waiting: false) == [.error])
        for slot in [SessionDockPlan.Slot.background, .queue] {
            let plan = SessionDockPlan(shown: [.background, .queue, .pullRequest], writing: false, opened: slot)
            #expect(plan.card == slot && plan.items.map(\.slot) == [slot])
        }
    }

    @Test func openingAnOrdinaryQueueWhileInputContinuesShowsTheList() {
        let plan = SessionDockPlan(shown: [.queue, .background], writing: true, opened: .queue)
        #expect(plan.card == .queue && plan.items.map(\.form) == [.full])
        let blocked = SessionDockPlan(shown: [.queue], writing: true, waiting: true)
        #expect(blocked.card == .queue && blocked.items.map(\.form) == [.small])
        let draft = SessionDockPlan(shown: [.queue], writing: true, waiting: true, focused: false)
        #expect(draft.items.map(\.form) == [.full])
        let interrupted = SessionDockPlan(shown: [.queue, .ask], writing: true, opened: .queue)
        #expect(interrupted.card == .ask && interrupted.items.map(\.form) == [.small])
    }

    @Test func aPairKeepsItsWordsUntilTheGlassWouldRunIntoTheArrow() {
        let pair = SessionPillRow(arrow: true)
        #expect(pair.widths([92, 174], in: 326) == [92, 174])
        #expect(pair.widths([92, 174], in: 320) == [92, 168])
        #expect(pair.widths([180, 200], in: 320) == [130, 130])
        #expect(pair.widths([190, 88], in: 320) == [172, 88])
        #expect(pair.widths([300], in: 320) == [268])
        #expect(SessionPillRow(arrow: false).widths([92, 174], in: 320) == [92, 174])
    }

    @Test func bothTotalsGiveWayBeforeTheFirstLabelShrinks() {
        let row = SessionPillRow(arrow: true)
        func fitted(_ full: [CGFloat], _ words: CGFloat) -> [CGFloat] {
            row.widths(row.naturalWidth(full) <= 360 ? full : [full[0], words], in: 360)
        }
        #expect(fitted([162, 206], 137) == [162, 137])
        #expect(fitted([162, 206], 200) == [150, 150])
        #expect(fitted([110, 214], 170) == [110, 170])
        #expect(fitted([110, 190], 120) == [110, 190])
    }

    @Test func fittedPairsDropTotalsThenShortenWakeThenShowOnlyTheNumber() {
        // Heights identify which complete row SwiftUI chose. Allow 8 between pills and 52 for the arrow.
        let view = SessionPillChoices(slots: [.wake, .pullRequest], arrow: true, canWake: true, numbered: true) { slot, fit in
            let wake = slot == .wake
            let width: CGFloat = wake ? (fit.shortWake ? 70 : 150) :
                (fit == .full ? 270 : fit == .number ? 80 : 200)
            Color.clear.frame(width: width, height: CGFloat(44 + fit.rawValue))
        }
        let host = UIHostingController(rootView: view.environment(\.dynamicTypeSize, .large))
        func check(_ width: CGFloat, _ fit: SessionPillFit) {
            let size = host.sizeThatFits(in: CGSize(width: width, height: 200))
            #expect(size.height == CGFloat(44 + fit.rawValue))
        }
        check(480, .full)
        check(479, .words)
        check(410, .words)
        check(409, .wake)
        check(330, .wake)
        check(329, .number)
        check(210, .number)
        check(209, .first)
        check(480, .full)
    }

    @Test func helpersNeverLoseTheirNamesToMakeRoomForASecondPill() {
        let view = SessionPillChoices(slots: [.background, .pullRequest], arrow: false, canWake: false, numbered: true) { slot, fit in
            let width: CGFloat = slot == .background ? 110 : (fit == .full ? 270 : fit == .number ? 80 : 200)
            Color.clear.frame(width: width, height: CGFloat(44 + fit.rawValue))
        }
        let host = UIHostingController(rootView: view.environment(\.dynamicTypeSize, .large))
        for (width, fit) in [(388, SessionPillFit.full), (318, .words), (317, .number), (197, .first), (388, .full)] {
            #expect(host.sizeThatFits(in: CGSize(width: CGFloat(width), height: 200)).height == CGFloat(44 + fit.rawValue))
        }
    }

    @Test func arrowOnlyMovesPillsWhenTheyWouldTouch() {
        #expect(SessionPillRow.leading(width: 358, pills: 180, arrow: true) == 89)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: true) == 6)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: false) == 29)
    }
}
