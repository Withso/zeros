import XCTest

/// Notices, rights and the setup: frames Session 129 to 136.
final class SessionNoticesTests: SessionCase {
    @MainActor private func notice(_ app: XCUIApplication, _ words: String, seconds: TimeInterval = 8) -> XCUIElement {
        let notice = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", words)).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: seconds), "“\(words)” didn’t show")
        return notice
    }

    @MainActor private func field(_ app: XCUIApplication) -> XCUIElement { app.textViews["chat-message"].firstMatch }

    /// The notice stands on one line under the title, over the chat, and reads well there.
    @MainActor private func check(_ app: XCUIApplication, _ words: String, _ name: String) throws {
        let pill = notice(app, words)
        // One line and its touch target; a second line would need more.
        XCTAssertLessThan(pill.frame.height, 50, "“\(words)” takes more than one line")
        XCTAssertGreaterThan(pill.frame.minY, app.buttons["session-title"].firstMatch.frame.maxY - 1)
        XCTAssertEqual(pill.frame.midX, app.frame.midX, accuracy: 2)
        shoot(app, name, settled: pill)
        try app.performAccessibilityAudit(for: .contrast) { $0.readsWellOnGlass }
    }

    @MainActor func testTheConnectionsNotices() throws {
        try check(launch("offline"), "Offline", "session-129-offline")
        try check(launch("reconnecting"), "Reconnecting…", "session-130-reconnecting")
    }

    @MainActor func testNotUpToDateIsTappedToTryAgain() throws {
        let app = launch("not-up-to-date")
        try check(app, "Not up to date", "session-131-not-up-to-date")
        let button = app.buttons.matching(NSPredicate(format: "label == %@", "Not up to date")).firstMatch
        XCTAssertTrue(button.isHittable, "The notice isn’t a button")
        button.tap()
        // The server still doesn't answer: it stays, and nothing else changes.
        XCTAssertTrue(button.waitForExistence(timeout: 3))
    }

    @MainActor func testRightsLeaveNoField() throws {
        for (sample, words, name) in [("view-only", "View only", "session-132-view-only"), ("archived", "Archived", "session-134-archived")] {
            let app = launch(sample)
            try check(app, words, name)
            XCTAssertFalse(field(app).exists, "\(sample) has a message field")
        }
    }

    @MainActor func testAsleepStandsInTheTitle() {
        let app = launch("asleep")
        let title = app.buttons["session-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.value as? String, "zeros, Asleep")
        XCTAssertFalse(app.descendants(matching: .any)["session-notice"].firstMatch.exists)
        shoot(app, "session-133-asleep")
    }

    @MainActor func testAfterALongSleepTheButtonWakesTheWorkspaceButTappingTheFieldDoesNot() throws {
        let app = launch("asleep-button")
        let button = app.buttons["Wake workspace"].firstMatch, message = app.buttons["composer-field"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8), "The button didn’t show")
        XCTAssertGreaterThanOrEqual(button.frame.height, 44)
        XCTAssertLessThanOrEqual(button.frame.maxY, message.frame.minY)
        shoot(app, "session-wake-button", settled: button)
        try app.performAccessibilityAudit(for: .contrast) { $0.readsWellOnGlass }
        message.tap()
        XCTAssertTrue(app.textViews["composer-text"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["session-title"].firstMatch.value as? String, "zeros, Asleep")
        XCTAssertTrue(button.waitForNonExistence(timeout: 5))
        app.swipeDown()
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        button.tap()
        expectAwake(app, button)
    }

    @MainActor func testTheFirstLetterWakesAWorkspaceAfterALongSleep() {
        let app = launch("asleep-button")
        let button = app.buttons["Wake workspace"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8))
        app.buttons["composer-field"].firstMatch.tap()
        let words = app.textViews["composer-text"].firstMatch
        XCTAssertTrue(words.waitForExistence(timeout: 5))
        XCTAssertTrue(button.waitForNonExistence(timeout: 5))
        words.typeText("H")
        expectAwake(app, button)
        XCTAssertEqual(words.value as? String, "H")
        shoot(app, "session-wake-button-writing", settled: words)
    }

    @MainActor private func expectAwake(_ app: XCUIApplication, _ button: XCUIElement) {
        XCTAssertTrue(button.waitForNonExistence(timeout: 8))
        let title = app.buttons["session-title"].firstMatch
        expectation(for: NSPredicate(format: "value != nil AND NOT (value CONTAINS 'Asleep')"), evaluatedWith: title)
        waitForExpectations(timeout: 8)
    }

    @MainActor func testATapInTheFieldWakesAWorkspaceThatJustFellAsleep() {
        let app = launch("asleep-use")
        let title = app.buttons["session-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.value as? String, "zeros, Asleep")
        XCTAssertFalse(app.buttons["Wake workspace"].exists)
        app.buttons["composer-field"].firstMatch.tap()
        let awake = XCTNSPredicateExpectation(predicate: NSPredicate(format: "NOT (value CONTAINS 'Asleep')"), object: title)
        XCTAssertEqual(XCTWaiter.wait(for: [awake], timeout: 8), .completed)
    }

    @MainActor func testAStartThatFailedSaysSoAndKeepsTheButton() {
        let app = launch("asleep-refused")
        let button = app.buttons["Wake workspace"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8))
        button.tap()
        XCTAssertTrue(app.staticTexts["The workspace didn’t start"].waitForExistence(timeout: 8))
        XCTAssertTrue(button.isHittable)
        shoot(app, "session-wake-failed", settled: button)
    }

    @MainActor func testTheReasonStandsInOnePlaceWithOneButton() {
        let wake = "Wake workspace", again = "Try again"
        let app = launch("asleep-failed")
        let reason = app.staticTexts["session-wake-words"].firstMatch
        XCTAssertTrue(app.buttons[wake].firstMatch.waitForExistence(timeout: 8) && reason.exists)
        let words = reason.label
        XCTAssertFalse(app.buttons[again].exists)
        XCTAssertGreaterThanOrEqual(app.buttons[wake].firstMatch.frame.minY - reason.frame.maxY, 7)
        shoot(app, "session-wake-reason", settled: reason)

        let sent = launch("asleep-failed-message")
        XCTAssertTrue(sent.buttons[again].firstMatch.waitForExistence(timeout: 8))
        XCTAssertFalse(sent.buttons[wake].exists)
        XCTAssertFalse(sent.staticTexts["session-wake-words"].exists)
        XCTAssertTrue(sent.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch.exists)
        shoot(sent, "session-wake-reason-message", settled: sent.buttons[again].firstMatch)
    }

    @MainActor func testALongReasonLeavesTheButtonInSightAtTheLargestTextSize() {
        let app = launch("asleep-failed", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let button = app.buttons["Wake workspace"].firstMatch, field = app.buttons["composer-field"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 8))
        shoot(app, "session-wake-reason-large", settled: button)
        XCTAssertTrue(button.isHittable && field.isHittable)
        XCTAssertGreaterThan(app.staticTexts["session-wake-words"].firstMatch.frame.maxY, 0)
        XCTAssertLessThanOrEqual(button.frame.maxY, field.frame.minY)
    }

    @MainActor func testTheSetupsLineOpensWhatItPrints() throws {
        let app = launch("setup-running")
        let line = app.buttons["session-setup"].firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 8), "The setup’s line didn’t show")
        XCTAssertGreaterThanOrEqual(line.frame.height, 44)
        shoot(app, "session-135-setup")
        try app.performAccessibilityAudit(for: .contrast) { $0.readsWellOnGlass }
        line.tap()
        XCTAssertTrue(app.navigationBars["Setup"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["$ pnpm install && pnpm prepare"].waitForExistence(timeout: 8), "The command didn’t show")
        XCTAssertTrue(app.staticTexts["Progress: resolved 412, reused 398"].exists)
        shoot(app, "session-135-setup-output")
    }

    @MainActor func testAFailedSetupIsShownAndGivenToTheAgent() throws {
        let app = launch("setup-failed")
        let again = app.buttons["setup-again"].firstMatch
        XCTAssertTrue(again.waitForExistence(timeout: 8), "The card didn’t show")
        XCTAssertTrue(app.staticTexts["The setup failed"].exists)
        shoot(app, "session-136-setup-failed")
        try app.performAccessibilityAudit(for: .contrast) { $0.readsWellOnGlass }
        app.buttons["setup-show"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["ELIFECYCLE  Command failed with exit code 1."].waitForExistence(timeout: 8), "What it printed didn’t show")
        shoot(app, "session-136-setup-output")
        app.navigationBars["Setup"].buttons.firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Setup"].waitForNonExistence(timeout: 5))
        again.tap()
        XCTAssertTrue(again.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["The setup failed"].exists)
    }
}
