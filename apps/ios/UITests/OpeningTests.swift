import XCTest

final class OpeningTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ app: XCUIApplication) {
        press(app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].firstMatch)
    }

    @MainActor func testLastChatIsReadableWhileTheWorkspaceAndHistoryRefresh() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launch()
        open(app)
        let title = app.buttons["session-title"].firstMatch
        press(title)
        press(words(app, "Planning session"))
        let message = words(app, "You said: What changed in the notebook?")
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        app.terminate()

        app.launchArguments.append("-fixture-opening-news")
        app.launch()
        open(app)
        XCTAssertTrue(eventually { message.exists || self.element(app, "session-skeleton").exists })
        XCTAssertTrue(message.exists, "The saved chat waited for the workspace")
        XCTAssertFalse(element(app, "session-skeleton").exists)
        XCTAssertTrue(element(app, "news-loader").waitForExistence(timeout: 5))
        let top = message.frame.minY
        XCTAssertTrue(eventually { (title.value as? String)?.contains("Revised plan") == true })
        XCTAssertTrue(words(app, "You said: The tests passed.").waitForExistence(timeout: 10))
        goes(app, "news-loader")
        XCTAssertEqual(message.frame.minY, top, accuracy: 1)
    }

    @MainActor private func offline(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-opening-reconnect"] + arguments
        app.launch()
        open(app)
        XCTAssertTrue(app.staticTexts["You’re offline"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Try again"].isHittable)
        return app
    }

    @MainActor func testTheFirstOpeningResumesWhenTheNetworkReturns() {
        let app = offline()
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 12))
        XCTAssertFalse(app.buttons["Try again"].exists)
    }

    @MainActor func testASecondMissWaitsForATap() {
        let app = offline("-fixture-opening-miss")
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 18))
        press(app.buttons["Try again"])
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
    }

    @MainActor func testBackLeavesTheFailedOpeningAlone() {
        let app = offline("-fixture-opening-miss")
        press(app.navigationBars.firstMatch.buttons.element(boundBy: 0))
        XCTAssertTrue(app.staticTexts["Offline"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Offline"].waitForNonExistence(timeout: 18))
        open(app)
        // Only the third request succeeds. A hidden retry would have spent the second already.
        XCTAssertTrue(app.staticTexts["Couldn’t load this chat"].waitForExistence(timeout: 5))
        press(app.buttons["Try again"])
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
    }
}
