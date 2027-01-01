import XCTest

final class SessionToolsTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ example: String, _ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchEnvironment["TOOLS_EXAMPLE"] = example
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        let more = app.buttons["More"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 15))
        if example == "new-chat" {
            press(more)
            press(app.buttons["New chat"].firstMatch)
            let heading = app.staticTexts["new-chat-title"]
            XCTAssertTrue(heading.waitForExistence(timeout: 5))
            XCTAssertEqual(heading.label, "New chat")
            type("Check available tools", into: app.textViews["workspace-draft"])
            press(app.buttons["create-workspace"])
            XCTAssertTrue(words(app, "You said: Check available tools").waitForExistence(timeout: 10))
            // A listed conversation must use its own inventory.
            let title = app.buttons["session-title"].firstMatch
            XCTAssertTrue(eventually(12) { (title.value as? String)?.contains("Listed tools chat") == true })
        }
        press(more)
        openDetailsMenu(app)
        press(app.buttons["Tools"].firstMatch)
        XCTAssertTrue(app.navigationBars["Tools"].waitForExistence(timeout: 5))
        return app
    }

    @MainActor func testAtRest() {
        let app = open("at-rest")
        let auth = words(app, "Linear"), check = words(app, "Calendar"), off = words(app, "Figma")
        XCTAssertTrue(auth.waitForExistence(timeout: 5))
        XCTAssertTrue(auth.label.hasSuffix("Needs you to sign in"), auth.label)
        XCTAssertTrue(app.buttons["Sign in, Linear"].firstMatch.isHittable)
        XCTAssertTrue(check.label.hasSuffix("Not verified") && off.label.hasSuffix("Off"))
        XCTAssertLessThan(auth.frame.midY, check.frame.midY)
        XCTAssertLessThan(check.frame.midY, off.frame.midY)
        XCTAssertEqual(app.switches.count, 0)
        shoot(app, "composer-73-at-rest")
    }

    @MainActor func testAsleepThenLive() {
        let app = open("asleep", "-fixture-asleep")
        let row = words(app, "Calendar"), line = words(app, "The workspace is asleep")
        XCTAssertTrue(eventually { row.exists && row.label.hasSuffix("Not verified") && line.exists })
        shoot(app, "composer-73-asleep")
        press(app.buttons["Start"].firstMatch)
        XCTAssertTrue(eventually(10) { !line.exists && row.exists && row.label.hasSuffix("Connected") })
    }

    @MainActor func testAsleepForLongThenLive() {
        let app = open("asleep", "-fixture-asleep", "-fixture-wake-button")
        let row = words(app, "Calendar"), line = words(app, "The workspace is asleep")
        // The chat under the sheet has the same button above its message field.
        let button = app.buttons.matching(NSPredicate(format: "label == 'Wake workspace' AND identifier != 'session-wake'")).firstMatch
        XCTAssertTrue(eventually { row.exists && line.exists && button.exists })
        XCTAssertFalse(app.buttons["Start"].exists)
        shoot(app, "composer-73-wake-button")
        press(button)
        XCTAssertTrue(eventually(10) { !line.exists && row.exists && row.label.hasSuffix("Connected") })
    }

    @MainActor func testNewChat() {
        let app = open("new-chat")
        XCTAssertTrue(words(app, "Calendar").waitForExistence(timeout: 5))
        shoot(app, "composer-73-new-chat")
    }

    @MainActor func testEmpty() {
        let app = open("empty")
        XCTAssertTrue(words(app, "No tools yet. Add them in Zeros on your Mac.").waitForExistence(timeout: 5))
        shoot(app, "composer-73-empty")
    }

    @MainActor func testFailed() {
        let app = open("failed")
        XCTAssertTrue(words(app, "Couldn’t load tools").waitForExistence(timeout: 10))
        shoot(app, "composer-73-failed")
        press(app.buttons["Try again"].firstMatch)
        XCTAssertTrue(words(app, "Calendar").waitForExistence(timeout: 5))
    }

    @MainActor func testLiveUpdatesWhileTheSheetStaysOpen() {
        let app = open("connecting")
        let row = words(app, "Calendar")
        XCTAssertTrue(eventually { row.exists && row.label.hasSuffix("Connecting") })
        XCTAssertTrue(eventually(12) { row.exists && row.label.hasSuffix("Connected") })
    }

    @MainActor func testAnEmptyLiveAnswerHasWords() {
        let app = open("live-empty")
        XCTAssertTrue(words(app, "No tools yet. Add them in Zeros on your Mac.").waitForExistence(timeout: 5))
    }

    @MainActor func testOfflineWithoutACopy() {
        let app = launch("offline")
        XCTAssertTrue(words(app, "Offline").waitForExistence(timeout: 5))
        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        press(app.buttons["Tools"].firstMatch)
        XCTAssertTrue(words(app, "You’re offline").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Try again"].exists)
    }

    @MainActor func testTheLargestText() {
        let app = open("at-rest", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        let name = words(app, "Linear"), button = app.buttons["Sign in, Linear"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        XCTAssertTrue(name.label.hasSuffix("Needs you to sign in"))
        XCTAssertLessThanOrEqual(name.frame.maxY, button.frame.minY)
        XCTAssertTrue(button.isHittable)
    }
}
