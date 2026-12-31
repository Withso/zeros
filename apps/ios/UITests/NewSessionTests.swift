import XCTest

final class NewSessionTests: SessionCase {
    @MainActor private func home(_ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchForTest()
        return app
    }

    @MainActor private func open(_ app: XCUIApplication) -> XCUIElement {
        let start = app.buttons["New Workspace"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        return field
    }

    @MainActor func testInterruptedDraftSurvivesRelaunch() {
        let app = home()
        let field = open(app)
        field.tap()
        field.typeText("Keep this draft")
        XCTAssertEqual(field.value as? String, "Keep this draft")
        app.terminate()
        app.launchForTest()
        XCTAssertEqual(open(app).value as? String, "Keep this draft")
    }

    @MainActor func testDictationKeepsWordsWithoutCreating() {
        let app = home(["-fixture-voice"])
        let field = open(app)
        app.buttons["repository-chip"].tap()
        let project = app.buttons["repo-example/project"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        app.buttons["voice"].tap()
        let speech = app.descendants(matching: .any)["voice-transcript"].firstMatch
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: "Yes, switch them, and make the timing match the desktop", timeout: 8))
        app.buttons["voice-done"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Yes, switch them, and make the timing match the desktop")
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }
}
