import XCTest

/// The steps of the agent: the grey line, the live line, and the sheet with its rows and boxes.
final class SessionStepsTests: SessionCase {
    /// The line of a finished group, by some of its words.
    @MainActor private func line(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-' AND label CONTAINS[c] %@", words)).firstMatch
    }

    @MainActor private func step(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'step-' AND label BEGINSWITH %@", words)).firstMatch
    }

    @MainActor private func open(_ line: XCUIElement, in app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(line.waitForExistence(timeout: 10), "The group’s line isn’t there")
        line.tap()
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5), "The sheet didn’t open")
        return close
    }

    /// Pulls the half high sheet up by its title, which stands beside the close button.
    @MainActor private func pullUp(_ app: XCUIApplication, by close: XCUIElement) {
        let corner = app.coordinate(withNormalizedOffset: .zero)
        let middle = app.frame.width / 2
        corner.withOffset(CGVector(dx: middle, dy: close.frame.midY))
            .press(forDuration: 0.05, thenDragTo: corner.withOffset(CGVector(dx: middle, dy: 40)))
    }

    @MainActor func testThinkingIsOneLiveLine() {
        let app = launch("thinking-29")
        let live = app.descendants(matching: .any)["session-live"].firstMatch
        XCTAssertTrue(live.waitForExistence(timeout: 10))
        XCTAssertTrue(live.label.hasPrefix("Thinking"), live.label)
        XCTAssertGreaterThanOrEqual(live.frame.height, 44)
        shoot(app, "session-29-thinking")
    }

    @MainActor func testGroupsStandBetweenTheMessages() {
        let app = launch("groups-30")
        XCTAssertTrue(line(app, "Explored 3 files").waitForExistence(timeout: 10))
        XCTAssertTrue(line(app, "Edited 2 files").exists)
        XCTAssertGreaterThanOrEqual(line(app, "Edited 2 files").frame.height, 44)
        shoot(app, "session-30-groups")
    }

    @MainActor func testAGroupOpensAndCloses() {
        let app = launch("steps-32")
        let close = open(line(app, "Edited 2 files"), in: app)
        XCTAssertTrue(app.buttons["turn-change"].firstMatch.waitForExistence(timeout: 5))
        let thought = step(app, "Thought for 8s")
        XCTAssertTrue(thought.waitForExistence(timeout: 5))
        XCTAssertLessThan(app.buttons["turn-change"].firstMatch.frame.midY, thought.frame.midY)
        shoot(app, "session-32-steps", settled: close)
        pullUp(app, by: close)
        shoot(app, "session-32-steps-up", settled: close)
        XCTAssertLessThan(close.frame.minY, app.frame.height * 0.2, "The sheet didn’t go up")
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 5), "The sheet stayed open")
    }

    @MainActor func testAChangeUnfoldsInItsPlaceAndFoldsAgain() {
        let app = launch("change-33", realNoticeTiming: true)
        let close = open(line(app, "Edited 2 files"), in: app)
        pullUp(app, by: close)
        let edit = step(app, "Edited ActivityLead.swift")
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        XCTAssertEqual(edit.value as? String, "Closed")
        edit.tap()
        let copy = app.buttons["copy-Change"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "The change didn’t open")
        XCTAssertEqual(edit.value as? String, "Open")
        XCTAssertTrue(step(app, "Edited PuzzleGlyph.swift").exists, "The other steps went away")
        shoot(app, "session-33-change", settled: close)
        checkCopy(copy, label: "Copy Change")
        edit.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5), "The change stayed open")
    }

    @MainActor func testARunningStepKeepsItsWordsWholeAtTheLargestText() {
        let app = launch("command-34", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let live = app.buttons["session-live"].firstMatch
        XCTAssertTrue(live.waitForExistence(timeout: 10))
        XCTAssertLessThan(live.frame.height, 215, "Two lines of words and the time, and no word broken in its middle")
        shoot(app, "session-34-command-largest", settled: live)
    }

    @MainActor func testACommandShowsWhatItPrintsWhileItRuns() {
        let app = launch("command-34")
        let live = app.buttons["session-live"].firstMatch
        let close = open(live, in: app)
        pullUp(app, by: close)
        step(app, "Running the iPhone tests").tap()
        XCTAssertTrue(app.buttons["copy-Command"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["copy-Output"].firstMatch.exists)
        shoot(app, "session-34-command", settled: close)
        // The agent goes on, and the sheet with it.
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        XCTAssertTrue(close.exists, "The sheet closed by itself")
    }

    @MainActor func testAFailedStepSaysSoAndShowsItsError() {
        let app = launch("failed-35")
        let close = open(line(app, "(1 failed)"), in: app)
        pullUp(app, by: close)
        let lint = step(app, "Checked the code style")
        XCTAssertTrue(lint.label.contains("Failed"), lint.label)
        lint.tap()
        XCTAssertTrue(app.buttons["copy-Error"].firstMatch.waitForExistence(timeout: 5))
        shoot(app, "session-35-failed", settled: close)
    }

    @MainActor func testEveryKindOfStepHasItsRow() throws {
        let app = launch("every-36")
        let any = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-'")).firstMatch
        let close = open(any, in: app)
        pullUp(app, by: close)
        XCTAssertTrue(step(app, "Deleted OldLoader.swift").exists)
        shoot(app, "session-36-every-step", settled: close)
        try checkEndsUnderTitle(app, in: app.scrollViews["steps-sheet"], after: close, pulling: -50)
        app.swipeUp()
        XCTAssertTrue(step(app, "Waited for 2 background tasks").waitForExistence(timeout: 5))
        shoot(app, "session-36-every-step-end", settled: close)
    }

    @MainActor func testMessagesAreRowsWhenTheyDontStandInTheChat() {
        let app = launch("folded-152", ["-session.inBetweenMessages", "NO"])
        let close = open(app.buttons["session-live"].firstMatch, in: app)
        shoot(app, "session-152-folded", settled: close)
        pullUp(app, by: close)
        shoot(app, "session-152-folded-up", settled: close)
        let said = step(app, "Two places draw the mark")
        XCTAssertTrue(said.exists, "What the agent said has no row")
        said.tap()
        let open = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'Open'"), object: said)
        XCTAssertEqual(XCTWaiter().wait(for: [open], timeout: 5), .completed, "The message didn’t unfold")
    }
}
