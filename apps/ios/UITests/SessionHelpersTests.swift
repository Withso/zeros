import XCTest

/// Helper agents and background tasks: their cards, a helper's page and a task's sheet.
final class SessionHelpersTests: SessionCase {
    @MainActor private func button(_ app: XCUIApplication, _ id: String, _ message: String) -> XCUIElement {
        let button = app.buttons[id].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10), message)
        return button
    }

    @MainActor func testOneHelperStandsInACard() {
        let app = launch("helper-37")
        let row = button(app, "helper-review", "The helper has no row")
        XCTAssertFalse(app.descendants(matching: .any)["helpers-head"].exists, "One helper needs no title over it")
        XCTAssertGreaterThanOrEqual(row.frame.height, 44)
        shoot(app, "session-37-helper", settled: row)
    }

    @MainActor func testAHelperOpensOnAPageAndBackReturns() {
        let app = launch("helper-page-38")
        button(app, "helper-review", "The helper has no row").tap()
        let task = app.descendants(matching: .any)["helper-task"].firstMatch
        XCTAssertTrue(task.waitForExistence(timeout: 5), "The page doesn’t say what the helper was asked")
        XCTAssertFalse(app.buttons["More"].exists, "You can only read on a helper’s page")
        shoot(app, "session-38-helper-page", settled: task)
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 5), "Back didn’t return to the chat")
        XCTAssertTrue(app.buttons["helper-review"].exists)
    }

    @MainActor func testSeveralHelpersStandTogether() {
        let app = launch("helpers-39")
        let head = app.descendants(matching: .any)["helpers-head"].firstMatch
        XCTAssertTrue(head.waitForExistence(timeout: 10), "Several helpers have no title")
        XCTAssertTrue(head.label.contains("4 helpers") && head.label.contains("1 done, 2 work, 1 failed"), head.label)
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'helper-'")).count, 4)
        shoot(app, "session-39-helpers", settled: head)
    }

    @MainActor func testBackgroundAgentsFoldAndOpenTheirPage() {
        let app = launch("background-agents-40")
        let head = button(app, "background-head", "The card of background agents is missing")
        head.tap()
        XCTAssertTrue(app.buttons["background-agent-mac"].waitForExistence(timeout: 5))
        XCTAssertEqual(head.label, "3 background agents")
        let row = button(app, "background-agent-mac", "The card has no rows")
        shoot(app, "session-40-background-agents", settled: row)

        head.tap()
        XCTAssertTrue(row.waitForNonExistence(timeout: 5), "The card didn’t fold")
        shoot(app, "session-40-folded", settled: head)
        head.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5), "The card didn’t unfold")

        row.tap()
        XCTAssertTrue(app.descendants(matching: .any)["helper-task"].firstMatch.waitForExistence(timeout: 5),
                      "A background agent didn’t open its page")
    }

    @MainActor func testBackgroundTasksStandAboveTheField() {
        let app = launch("background-tasks-41")
        let head = button(app, "background-head", "The card of background tasks is missing")
        head.tap()
        XCTAssertTrue(app.buttons["background-task-tests"].waitForExistence(timeout: 5))
        XCTAssertEqual(head.label, "2 background tasks")
        XCTAssertEqual(app.buttons["background-task-tests"].label, "pnpm test:all")
        shoot(app, "session-41-background-tasks", settled: head)
    }

    @MainActor func testBothKindsShareOneCard() {
        let app = launch("background-both")
        let head = button(app, "background-head", "The card is missing")
        head.tap()
        XCTAssertTrue(app.buttons["background-agent-mac"].waitForExistence(timeout: 5))
        XCTAssertEqual(head.label, "3 background agents")
        shoot(app, "session-40-both", settled: head)
        head.tap()
        XCTAssertTrue(app.buttons["background-agent-mac"].waitForNonExistence(timeout: 5), "The card didn’t fold")
        XCTAssertEqual(head.label, "3 background agents, 2 tasks")
    }

    @MainActor func testATaskShowsItsOutputAndStops() {
        let app = launch("task-42")
        button(app, "background-head", "The tasks didn’t show").tap()
        button(app, "background-task-tests", "The task has no row").tap()
        let output = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '1,002 passed'")).firstMatch
        XCTAssertTrue(output.waitForExistence(timeout: 10), "The task’s output isn’t there")
        shoot(app, "session-42-task", settled: output)

        let stop = button(app, "task-stop", "A running task has no stop")
        stop.tap()
        XCTAssertTrue(stop.waitForNonExistence(timeout: 10), "The task didn’t stop")
        XCTAssertTrue(app.descendants(matching: .any)["task-title"].firstMatch.label.contains("Stopped"))
        shoot(app, "session-42-stopped", settled: output)

        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.buttons["background-task-tests"].waitForNonExistence(timeout: 5), "A stopped task kept its row")
        XCTAssertEqual(app.buttons["background-head"].label, "1 background task")
    }

    @MainActor func testATaskWithoutOutputSaysSo() {
        let app = launch("task-42")
        button(app, "background-head", "The tasks didn’t show").tap()
        button(app, "background-task-server", "The server has no row").tap()
        XCTAssertTrue(app.staticTexts["task-words"].firstMatch.waitForExistence(timeout: 10), "An empty output needs a word")
        XCTAssertEqual(app.staticTexts["task-words"].firstMatch.label, "No output yet")
    }
}
