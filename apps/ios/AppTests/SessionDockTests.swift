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
        #expect(row.widths([162, 206], in: 360, shortStatus: 137) == [162, 137])
        #expect(row.widths([162, 206], in: 360, shortStatus: 200) == [150, 150])
        #expect(row.widths([110, 214], in: 360, shortStatus: 170) == [110, 170])
        #expect(row.widths([110, 190], in: 360, shortStatus: 120) == [110, 190])
    }

    @Test func arrowOnlyMovesPillsWhenTheyWouldTouch() {
        #expect(SessionPillRow.leading(width: 358, pills: 180, arrow: true) == 89)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: true) == 6)
        #expect(SessionPillRow.leading(width: 358, pills: 300, arrow: false) == 29)
    }
}
