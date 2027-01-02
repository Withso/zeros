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

    private func fit(_ width: CGFloat, _ first: CGFloat, _ full: CGFloat, words: CGFloat, arrow: Bool = true) -> SessionPillFit? {
        let view = SessionPillChoices(slots: [.background, .pullRequest], arrow: arrow, canWake: false, numbered: false) { slot, fit in
            let helper: CGFloat = fit == .compact ? 80 : first
            Color.clear.frame(width: slot == .background ? helper : fit == .full ? full : words, height: CGFloat(44 + fit.rawValue))
        }
        let host = UIHostingController(rootView: view.environment(\.dynamicTypeSize, .large))
        let height = host.sizeThatFits(in: CGSize(width: width, height: 200)).height
        return SessionPillFit(rawValue: Int(height) - 44)
    }

    @Test func aPairKeepsItsWordsUntilTheGlassWouldRunIntoTheArrow() {
        #expect(fit(326, 92, 174, words: 174) == .full)
        #expect(fit(320, 92, 174, words: 174) == .first)
        #expect(fit(320, 180, 200, words: 200) == .first)
        #expect(fit(320, 190, 88, words: 88) == .first)
        #expect(fit(320, 300, 88, words: 88) == .compact)
        #expect(fit(320, 92, 174, words: 174, arrow: false) == .full)
    }

    @Test func bothTotalsGiveWayBeforeTheFirstLabelShrinks() {
        #expect(fit(360, 162, 206, words: 137) == .words)
        #expect(fit(360, 162, 206, words: 200) == .first)
        #expect(fit(360, 110, 214, words: 170) == .words)
        #expect(fit(360, 110, 190, words: 120) == .full)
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

    @Test func theLargestPairGivesWayOnlyWhenTheSecondPillCannotFit() {
        func height(_ width: CGFloat, arrow: Bool, numbered: Bool) -> CGFloat {
            let view = SessionPillChoices(slots: [.background, .pullRequest], arrow: arrow, canWake: false, numbered: numbered) { slot, fit in
                let status: CGFloat = fit == .full ? 370 : fit == .number ? 112 : 132
                let first: CGFloat = fit == .compact ? 80 : 202
                Color.clear.frame(width: slot == .background ? first : status, height: CGFloat(68 + fit.rawValue))
            }
            let host = UIHostingController(rootView: view.environment(\.dynamicTypeSize, .accessibility5))
            return host.sizeThatFits(in: CGSize(width: width, height: 200)).height
        }
        for (width, arrow, numbered, fit) in [
            (374, false, false, SessionPillFit.words), (394, true, false, .words), (393, true, false, .first),
            (374, true, false, .first), (374, true, true, .number), (373, true, true, .first),
            (254, true, false, .first), (253, true, false, .compact), (374, false, false, .words),
        ] {
            #expect(height(CGFloat(width), arrow: arrow, numbered: numbered) == CGFloat(68 + fit.rawValue))
        }
    }

    /// At the largest text, over the keyboard of an iPhone with a home button: the words scroll before the card passes the title.
    @Test func aSmallCardTakesOnlyTheRoomUnderTheTitle() {
        func height(_ room: CGFloat) -> CGFloat {
            let view = SessionSmallCard {
                Text(verbatim: "Do you want to run this command?").boardFont(15, weight: .semibold).fixedSize(horizontal: false, vertical: true)
            } button: {
                SessionCardButton(title: Text(verbatim: "Answer"), fits: true, small: true) {}
            }
            let host = UIHostingController(rootView: view.environment(\.sessionSmallCardRoom, room).environment(\.dynamicTypeSize, .accessibility5))
            return host.sizeThatFits(in: CGSize(width: 355, height: 1000)).height
        }
        let whole = height(0)
        #expect(whole > 200 && height(260) == whole)
        #expect(height(168) <= 168 && height(168) > 140)
    }

    @Test func arrowOnlyMovesPillsWhenTheyWouldTouch() {
        #expect(SessionPillRow.leading(width: 358, pills: 180, arrow: true) == 89)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: true) == 6)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: false) == 29)
    }
}
