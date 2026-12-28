import XCTest

final class AsleepListsTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-asleep"] + arguments
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15))
        return app
    }

    @MainActor func testFilesWaitForStart() {
        let app = open()
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("@", into: app.textViews["composer-text"])
        XCTAssertTrue(words(app, "The workspace is asleep").waitForExistence(timeout: 5))
        shoot(app, "session-151-files")
        press(app.buttons["Start"].firstMatch)
        let file = app.buttons.matching(NSPredicate(format: "identifier == 'composer-list-row' AND label BEGINSWITH 'ActivityLead.swift'")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 10))
        XCTAssertFalse(words(app, "The workspace is asleep").exists)
    }

    @MainActor func testCommandsRemainAvailable() {
        let app = open()
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("/co", into: app.textViews["composer-text"])
        XCTAssertTrue(words(app, "/compact").waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "The workspace is asleep").exists)
        XCTAssertTrue(app.buttons["Start"].firstMatch.isHittable)
    }

    @MainActor func testToolsForViewer() {
        let app = open("-fixture-view-only")
        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        press(app.buttons["Tools"].firstMatch)
        XCTAssertTrue(words(app, "The workspace is asleep").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Start"].exists)
    }
}
