import XCTest

/// Real sessions, including cold starts with no local record of the original message.
final class SessionTroubleCardTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ scenario: String, _ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-trouble-" + scenario] + arguments
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        visit(app)
        return app
    }

    @MainActor private func visit(_ app: XCUIApplication) {
        app.launchForTest()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 20))
        press(workspace)
        let title = app.buttons["session-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 15))
        press(title)
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch)
        XCTAssertTrue(bubble("Check the notebook", app).waitForExistence(timeout: 10))
    }

    @MainActor private func bubble(_ text: String, _ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label CONTAINS %@", text)).firstMatch
    }

    @MainActor private func continued(_ app: XCUIApplication) {
        XCTAssertTrue(bubble("Continue", app).waitForExistence(timeout: 25))
        goes(app, "queue-card")
        goes(app, "trouble-card")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "message-text").count, 2)
    }

    @MainActor func testExpiredTurnKeepsHistoryAndOffersOneContextTile() {
        let app = open("expired")
        let title = words(app, "This chat can’t go on")
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        XCTAssertEqual(title.label, "This chat can’t go on")
        XCTAssertEqual(app.buttons.matching(identifier: "trouble-act").count, 1)
        XCTAssertEqual(app.buttons["trouble-act"].label, "New chat")
        XCTAssertFalse(app.buttons["session-pull-request"].exists || app.buttons["queue-card"].exists)
        shoot(app, "chat-expired")
        press(app.buttons["trouble-act"])
        XCTAssertTrue(app.textViews["workspace-draft"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "new-chat-context-remove").count, 1)
        shoot(app, "chat-expired-context")
        press(app.buttons["close-new-chat"])
        XCTAssertTrue(bubble("Check the notebook", app).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["trouble-act"].exists)
    }

    @MainActor func testContinueThenWaitsForTheResetAndSurvivesBackgrounding() {
        let app = open("limit")
        XCTAssertTrue(words(app, "Usage limit reached").waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "Usage limit reached").label.contains("Works again"))
        XCTAssertEqual(app.buttons["trouble-act"].label, "Continue then")
        XCTAssertFalse(app.buttons["session-pull-request"].exists || app.buttons["queue-card"].exists)
        shoot(app, "dock-limit-reached", settled: app.buttons["trouble-act"])
        press(app.buttons["trouble-act"])
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5))
        XCTAssertFalse(bubble("Continue", app).exists)
        XCUIDevice.shared.press(.home)
        app.activate()
        continued(app)
    }

    @MainActor func testTheCreatorIsNamedAfterTheTurnFailed() {
        let app = open("creator")
        XCTAssertTrue(words(app, "Maya has to connect Claude Code").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["trouble-act"].exists)
    }

    @MainActor func testMyOwnLoginSendsMeToTheMac() {
        let app = open("mine")
        XCTAssertTrue(words(app, "Claude Code is signed out").waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "Sign in again in Zeros on your Mac").exists)
    }

    @MainActor func testARefusalWaitsInTheQueueUntilTheCreatorReconnects() {
        let app = open("refused")
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type("Read the notes", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        let queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) { queue.exists && queue.label.contains("Maya has to connect Claude Code") })
        XCTAssertEqual(app.buttons["choose-agent"].label, "Choose an agent")
        XCTAssertFalse(element(app, "trouble-card").exists)
        goes(app, "queue-card", within: 30)
        XCTAssertTrue(bubble("Read the notes", app).waitForExistence(timeout: 10))
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "message-text").count, 2)
    }

    @MainActor func testMyRefusedMessageSaysWhereToSignBackIn() {
        let app = open("mineRefused")
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type("Check my account", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        let queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) {
            queue.exists && queue.label.contains("Claude Code is signed out")
                && queue.label.contains("Sign in again in Zeros on your Mac")
        })
        XCTAssertFalse(app.buttons["choose-agent"].exists)
        XCTAssertGreaterThan(queue.frame.height, 74)
        shoot(app, "waiting-sign-in-guidance", settled: queue)
        goes(app, "queue-card", within: 30)
        XCTAssertTrue(bubble("Check my account", app).waitForExistence(timeout: 10))
    }

    @MainActor func testASignedOutAgentCanBeReplacedWhileTheMessageWaits() {
        let app = open("signedOutCursor")
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type("Check the examples", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        let queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) {
            queue.exists && queue.label.contains("Cursor is signed out")
                && queue.label.contains("Sign in again in Zeros on your Mac")
        })
        let choose = app.buttons["choose-agent"]
        XCTAssertEqual(choose.label, "Choose an agent")
        press(choose)
        press(app.buttons["Codex"])
        press(app.buttons["GPT-5.5"])
        XCTAssertTrue(bubble("Check the examples", app).waitForExistence(timeout: 10))
        XCTAssertFalse(bubble("Check the notebook", app).exists)
    }

    @MainActor func testThePlanWarningStaysClosedForTheSameCycle() {
        let app = open("plan", "-fixture-dock-working")
        let warning = words(app, "90% of the 5-hour limit used")
        XCTAssertTrue(warning.waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "trouble-card").exists)
        XCTAssertGreaterThanOrEqual(warning.frame.height, 44)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["session-pull-request"].exists)
        shoot(app, "dock-limit", settled: warning)
        press(app.buttons["trouble-close"])
        XCTAssertTrue(warning.waitForNonExistence(timeout: 5))
        app.terminate()
        visit(app)
        XCTAssertFalse(warning.waitForExistence(timeout: 3))
    }

    @MainActor func testTheLargerOfTwoWindowsWinsForThisChatsProvider() {
        let app = open("weekly")
        XCTAssertTrue(words(app, "96% of the weekly limit used").waitForExistence(timeout: 10))
        XCTAssertFalse(words(app, "90% of the 5-hour limit used").exists)
    }

    @MainActor func testCursorCompactsAndOnlyThenResumesTheRequest() {
        let app = open("compact")
        XCTAssertTrue(words(app, "This chat is too long").waitForExistence(timeout: 10))
        let button = app.buttons["trouble-act"]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        XCTAssertEqual(button.label, "Compact")
        press(button)
        continued(app)
    }

    @MainActor func testAFailedCompactOffersAnotherTryWithoutResending() {
        let app = open("failedCompact")
        press(app.buttons["trouble-act"])
        XCTAssertTrue(words(app, "Couldn’t make room").waitForExistence(timeout: 15))
        XCTAssertEqual(app.buttons["trouble-act"].label, "Try again")
        XCTAssertFalse(bubble("Continue", app).exists)
    }

    @MainActor func testANewerMessageWhileCompactingCancelsTheContinuation() {
        let app = open("superseded")
        press(app.buttons["trouble-act"])
        XCTAssertTrue(bubble("Leave it alone", app).waitForExistence(timeout: 15))
        XCTAssertFalse(bubble("Continue", app).waitForExistence(timeout: 3))
        XCTAssertFalse(element(app, "queue-card").exists)
    }

    @MainActor func testSharedCursorChatExplainsTheLimitWithoutCompact() {
        let app = open("shared")
        XCTAssertTrue(words(app, "This chat is too long").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["trouble-act"].waitForExistence(timeout: 2))
    }

    @MainActor func testMyOtherDeviceCanContinueAfterSleepWithThePhoto() {
        let app = open("slept", "-fixture-my-turn", "-fixture-asleep")
        XCTAssertTrue(words(app, "The workspace fell asleep").waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons["trouble-act"].label, "Continue")
        press(app.buttons["trouble-act"])
        continued(app)
    }

    @MainActor func testMyOtherDeviceCanContinueAfterTheWorkerWentSilent() {
        let app = open("silent", "-fixture-my-turn")
        // Either the Stop line or the card can encounter the fixture's one lost receipt page.
        XCTAssertFalse(bubble("Continue", app).exists)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(words(app, "The workspace stopped answering").waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons["trouble-act"].label, "Continue")
        press(app.buttons["trouble-act"])
        continued(app)
    }

    @MainActor func testAStopOrATeammatesTurnNeverOffersContinue() {
        for (reason, who) in [("stopped", "-fixture-my-turn"), ("silent", "-fixture-their-turn")] {
            let app = open(reason, who)
            XCTAssertFalse(element(app, "trouble-card").waitForExistence(timeout: 3))
            app.terminate()
        }
    }

    @MainActor func testTheDismissedToolHintStaysClosedAfterRelaunch() {
        let app = open("tool", "-fixture-dock-working")
        let hint = words(app, "Linear needs you to sign in")
        XCTAssertTrue(hint.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["trouble-act"].label, "Sign in")
        XCTAssertFalse(app.buttons["session-pull-request"].exists || app.buttons["queue-card"].exists)
        shoot(app, "dock-tool-sign-in", settled: hint)
        press(app.buttons["trouble-close"])
        XCTAssertTrue(hint.waitForNonExistence(timeout: 5))
        app.terminate()
        visit(app)
        XCTAssertFalse(hint.waitForExistence(timeout: 3))
    }

    @MainActor func testTheRetryNoticeChangesTheLiveLine() {
        let app = open("reconnecting")
        let line = element(app, "session-live")
        XCTAssertTrue(eventually(10) { line.exists && line.label.hasPrefix("Reconnecting the agent…") })
        XCTAssertFalse(element(app, "trouble-card").exists)
    }
}
