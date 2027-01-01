import XCTest

final class OpeningTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ app: XCUIApplication) {
        press(app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].firstMatch)
    }

    @MainActor private func event(_ app: XCUIApplication, _ value: String, advance: Bool = true, line: UInt = #line) {
        let button = app.buttons["opening-event"].firstMatch
        let answered = eventually { button.exists && button.value as? String == value }
        if !answered { return XCTFail("Expected \(value), got \(button.value as? String ?? "no event")", line: line) }
        if advance { press(button, line: line) }
    }

    @MainActor private func savedChat(long: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + (long ? ["-fixture-opening-long"] : [])
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchForTest()
        open(app)
        press(app.buttons["session-title"].firstMatch)
        press(words(app, long ? "Long session" : "Planning session"))
        let message = words(app, long ? "You said: Notebook entry 503" : "You said: What changed in the notebook?")
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        app.terminate()
        return app
    }

    @MainActor func testADeletedChatLeavesTheSavedCopyAndGoesBackHome() {
        let app = savedChat()
        app.launchArguments.append("-fixture-opening-deleted")
        app.launchForTest()
        open(app)
        let message = words(app, "You said: What changed in the notebook?")
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        event(app, "online 1")
        XCTAssertTrue(app.staticTexts["This chat is no longer available"].waitForExistence(timeout: 12))
        XCTAssertFalse(message.exists)
        press(app.buttons["Back to Home"])
        XCTAssertTrue(app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].waitForExistence(timeout: 5))
    }

    @MainActor func testNewChatRecoversTheQueueAndDraftAfterDeletion() {
        let app = savedChat()
        app.launchArguments.append("-fixture-opening-deleted")
        app.launchForTest()
        open(app)
        XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        let field = app.textViews["composer-text"]
        press(app.buttons["composer-field"])
        type("Check the notes", into: field)
        press(app.buttons["composer-send"])
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("Next draft", into: field)

        event(app, "online 1")
        press(app.buttons["Back to Home"])
        open(app)
        press(app.buttons["session-title"].firstMatch)
        press(app.buttons["New chat"].firstMatch)
        let recovered = app.textViews["workspace-draft"]
        XCTAssertTrue(eventually(10) { recovered.exists && recovered.value as? String == "Check the notes\n\nNext draft" })
        XCTAssertFalse(app.buttons["queue-card"].exists)
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor func testLastChatIsReadableWhileTheWorkspaceAndHistoryRefresh() {
        let app = savedChat()
        app.launchArguments.append("-fixture-opening-news")
        app.launchForTest()
        open(app)
        let message = words(app, "You said: What changed in the notebook?")
        let title = app.buttons["session-title"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 10), "The saved chat waited for the workspace")
        XCTAssertFalse(element(app, "session-skeleton").exists)
        XCTAssertTrue(element(app, "news-loader").waitForExistence(timeout: 5))
        waitUntilStill(message)
        let top = message.frame.minY
        event(app, "online 1")
        XCTAssertTrue(eventually { (title.value as? String)?.contains("Revised plan") == true })
        XCTAssertEqual(message.frame.minY, top, accuracy: 1)
        event(app, "online 1")
        XCTAssertTrue(words(app, "You said: The tests passed.").waitForExistence(timeout: 10))
        goes(app, "news-loader")
        XCTAssertEqual(message.frame.minY, top, accuracy: 1)
    }

    @MainActor func testAPartlyVisibleRowStaysPutThroughBothReplies() throws {
        let app = savedChat(long: true)
        app.launchArguments.append("-fixture-opening-news")
        app.launchForTest()
        open(app)
        XCTAssertTrue(element(app, "news-loader").waitForExistence(timeout: 10))
        let edge = app.navigationBars.firstMatch.frame.maxY
        let entries = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'You said: Notebook entry'"))
        var partlyShown: XCUIElement?
        for _ in 0..<4 where partlyShown == nil {
            app.swipeDown(velocity: .slow)
            partlyShown = entries.allElementsBoundByIndex.first { $0.frame.minY < edge && $0.frame.maxY > edge }
        }
        let row = try XCTUnwrap(partlyShown)
        let top = row.frame.minY, message = words(app, row.label)
        XCTAssertFalse(words(app, "You said: Notebook entry 503").isHittable)
        event(app, "online 1")
        XCTAssertTrue(eventually { (app.buttons["session-title"].firstMatch.value as? String)?.contains("Revised plan") == true })
        XCTAssertEqual(message.frame.minY, top, accuracy: 1)
        event(app, "online 1")
        let latest = app.buttons["jump-latest"]
        XCTAssertTrue(eventually { latest.exists && latest.value as? String == "New messages" })
        XCTAssertFalse(app.buttons["new-activity"].exists)
        shoot(app, "dock-news", settled: latest)
        XCTAssertEqual(message.frame.minY, top, accuracy: 1)
        let reply = words(app, "You said: The tests passed.")
        XCTAssertFalse(reply.isShown)
        let screen = app.frame, target = latest.frame
        XCTAssertTrue(latest.isEnabled)
        XCTAssertTrue(screen.contains(target))
        XCTAssertGreaterThanOrEqual(target.width, 44)
        XCTAssertGreaterThanOrEqual(target.height, 44)
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: target.midX - screen.minX, dy: target.midY - screen.minY)).tap()
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        XCTAssertTrue(latest.waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually { reply.isShown && reply.frame.maxY <= element(app, "composer").frame.minY })
    }

    @MainActor func testASavedZeroCountOpensAtTheNewestRowsBeforeTheListAnswers() {
        let app = XCUIApplication()
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchArguments = ["-fixture-account", "-fixture-opening-zero"]
        app.launchForTest()
        open(app)
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 10))
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-opening-populated"]
        app.launchForTest()
        open(app)
        XCTAssertTrue(element(app, "session-skeleton").waitForExistence(timeout: 10))
        event(app, "online 1")
        XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        event(app, "online 2")
        XCTAssertTrue(element(app, "session-timeline").exists)
    }

    @MainActor private func offline(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-opening-reconnect"] + arguments
        app.launchForTest()
        open(app)
        XCTAssertTrue(app.staticTexts["You’re offline"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Try again"].isHittable)
        return app
    }

    @MainActor func testTheFirstOpeningResumesWhenTheNetworkReturns() {
        let app = offline()
        event(app, "offline 1")
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 12))
        event(app, "online 2", advance: false)
        XCTAssertFalse(app.buttons["Try again"].exists)
    }

    @MainActor func testTheNetworkReturnsBeforeTheFailedReadEnds() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-opening-reconnect", "-fixture-opening-late", "-fixture-opening-miss"]
        app.launchForTest()
        open(app)
        event(app, "offline 1")
        event(app, "online 1")
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 10))
        event(app, "online 2", advance: false)
        press(app.buttons["Try again"])
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
        // Opening the chat itself refreshes the list once more.
        event(app, "online 4", advance: false)
    }

    @MainActor func testASecondMissWaitsForATap() {
        let app = offline("-fixture-opening-miss")
        event(app, "offline 1")
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 10))
        event(app, "online 2", advance: false)
        press(app.buttons["Try again"])
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
        // Opening the chat itself refreshes the list once more.
        event(app, "online 4", advance: false)
    }

    @MainActor func testBackLeavesTheFailedOpeningAlone() {
        let app = offline("-fixture-opening-miss")
        press(app.navigationBars.firstMatch.buttons.element(boundBy: 0))
        XCTAssertTrue(app.staticTexts["Offline"].waitForExistence(timeout: 5))
        event(app, "offline 1")
        XCTAssertTrue(app.staticTexts["Offline"].waitForNonExistence(timeout: 5))
        event(app, "online 1", advance: false)
        open(app)
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 5))
        event(app, "online 2", advance: false)
        press(app.buttons["Try again"])
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
        // Opening the chat itself refreshes the list once more.
        event(app, "online 4", advance: false)
    }
}
