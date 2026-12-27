import XCTest

final class SessionChangeCountTests: SessionCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testSleepingWorkspaceKeepsItsFullCountAfterRelaunch() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-change-count"]
        for asleep in [false, true] {
            if asleep { app.launchArguments.append("-fixture-asleep") }
            app.launch()
            let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
            XCTAssertTrue(workspace.waitForExistence(timeout: 15))
            workspace.tap()
            let title = app.buttons["session-title"].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            title.tap()
            let chat = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch
            XCTAssertTrue(chat.waitForExistence(timeout: 5))
            chat.tap()
            let turn = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '1 changed file'")).firstMatch
            XCTAssertTrue(turn.waitForExistence(timeout: 10))
            let count = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request' AND label == '3 changed files'")).firstMatch
            XCTAssertTrue(count.waitForExistence(timeout: 10))
            if asleep {
                XCTAssertTrue((title.value as? String)?.contains("Asleep") == true)
                shoot(app, "session-133-saved-count", settled: count)
                count.tap()
                XCTAssertTrue(app.staticTexts["The workspace is asleep"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["Start"].exists)
            }
            app.terminate()
        }
    }
}
