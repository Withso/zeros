import Testing
@testable import Zeros

/// The place above the message field: its order, its limit of two cards, and how they fold.
@MainActor struct SessionDockTests {
    private func plan(_ shown: Set<SessionDockPlan.Slot>, writing: Bool = false) -> [String] {
        SessionDockPlan(shown: shown, writing: writing).items.map { "\($0.slot) \($0.form)" }
    }

    @Test func nothingStandsThereWithoutAReason() {
        #expect(plan([]).isEmpty)
    }

    @Test func whatNeedsYouStandsOnTopAndTheQueueNextToTheField() {
        #expect(plan([.queue, .ask]) == ["ask full", "queue line"])
        #expect(plan([.queue, .background]) == ["background full", "queue line"])
        #expect(plan([.queue, .error]) == ["error full", "queue line"])
    }

    @Test func neverMoreThanTwoCards() {
        #expect(plan(Set(SessionDockPlan.Slot.allCases)) == ["ask full", "error line", "wake full"])
        #expect(plan([.error, .background, .queue, .pullRequest]) == ["error full", "queue line"])
    }

    @Test func cardsFoldWhileYouWrite() {
        #expect(plan([.ask], writing: true) == ["ask small"])
        #expect(plan([.ask, .queue], writing: true) == ["ask small", "queue line"])
        #expect(plan([.queue], writing: true) == ["queue small"])
    }

    @Test func quietLinesWaitUntilNothingAsksAndYouDontWrite() {
        #expect(plan([.pullRequest]) == ["pullRequest full"])
        #expect(plan([.pullRequest, .setup]) == ["setup full"])
        #expect(plan([.pullRequest, .ask]) == ["ask full"])
        #expect(plan([.pullRequest, .queue]) == ["queue full", "pullRequest full"])
        #expect(plan([.pullRequest], writing: true).isEmpty)
    }

    @Test func theWakeButtonStandsNextToTheFieldAlsoWhileYouWrite() {
        #expect(plan([.wake], writing: true) == ["wake full"])
        #expect(plan([.wake, .pullRequest]) == ["pullRequest full", "wake full"])
        #expect(plan([.wake, .error, .background]) == ["error full", "background line", "wake full"])
    }
}
