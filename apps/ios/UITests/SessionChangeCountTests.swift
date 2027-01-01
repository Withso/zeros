import XCTest

final class SessionChangeCountTests: SessionCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testSleepingWorkspaceKeepsItsFullCountAfterRelaunch() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-change-count"]
        app.launchEnvironment["FIXTURE_COUNT_RUN"] = UUID().uuidString
        for launch in 1...3 {
            if launch == 2 { app.launchArguments.append("-fixture-asleep") }
            if launch == 3 { app.launchEnvironment["FIXTURE_COUNT_RUN"] = UUID().uuidString }
            app.launchForTest()
            let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
            XCTAssertTrue(workspace.waitForExistence(timeout: 15))
            workspace.tap()
            let title = app.buttons["session-title"].firstMatch
            XCTAssertTrue(title.waitForExistence(timeout: 10))
            XCTAssertTrue(title.wait(for: \.isHittable, toEqual: true, timeout: 5))
            waitUntilStill(title)
            title.tap()
            let chat = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch
            XCTAssertTrue(chat.waitForExistence(timeout: 5))
            chat.tap()
            let turn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-' AND label BEGINSWITH 'Edited 1 file'")).firstMatch
            XCTAssertTrue(turn.waitForExistence(timeout: 10))
            let count = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request' AND label == '3 changed files'")).firstMatch
            if launch == 3 {
                // A different run starts asleep and has never counted this workspace.
                XCTAssertFalse(count.waitForExistence(timeout: 3))
                app.terminate()
                return
            }
            XCTAssertTrue(count.waitForExistence(timeout: 10))
            if launch == 1 {
                // The fixture holds the count save until this read and answers only once the write completes.
                count.tap()
                XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
                app.buttons["status-files"].firstMatch.tap()
                let file = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'notes.md,'")).firstMatch
                XCTAssertTrue(file.waitForExistence(timeout: 10))
                file.tap()
                let line = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Line 1, added, New notes'")).firstMatch
                XCTAssertTrue(line.waitForExistence(timeout: 10))
            } else {
                XCTAssertTrue((title.value as? String)?.contains("Asleep") == true)
                shoot(app, "session-133-saved-count", settled: count)
                count.tap()
                XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
                app.buttons["status-files"].firstMatch.tap()
                XCTAssertTrue(app.staticTexts["The workspace is asleep"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["Start"].exists)
            }
            app.terminate()
        }
    }
}
