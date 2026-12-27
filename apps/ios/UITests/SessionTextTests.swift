import XCTest

/// The agent's text, its code and its tables, against the frames 14 to 17 and 31.
final class SessionTextTests: SessionCase {
    private let largest = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]

    /// A text on screen that has these words. A chip's words have spaces around them.
    @MainActor private func words(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    @MainActor private func link(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.links.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    @MainActor private func table(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["session-table"].firstMatch
    }

    @MainActor func testLargestText() {
        let app = launch("largest-14", largest)
        XCTAssertTrue(words(app, "Run stream on iOS").waitForExistence(timeout: 10))
        shoot(app, "session-14-largest-text")
    }

    @MainActor func testEverythingFitsAtTheLargestText() {
        for sample in ["text-15", "code-16"] {
            let app = launch(sample, largest)
            let last = words(app, sample == "text-15" ? "RUN_STREAM_CYCLE_MS" : "Only the sizes differ")
            for _ in 0..<12 where !(last.exists && last.isHittable) { app.swipeUp() }
            XCTAssertTrue(last.exists)
            XCTAssertLessThanOrEqual(last.frame.maxX, app.frame.maxX)
            shoot(app, "session-14-largest-" + sample)
        }
    }

    @MainActor func testHeadingsListsAndLinks() {
        let app = launch("text-15")
        XCTAssertTrue(words(app, "What is left for the loader").waitForExistence(timeout: 10))
        shoot(app, "session-15-text")
        XCTAssertTrue(link(app, "the Mac’s source").exists)
        XCTAssertFalse(words(app, "[x]").exists, "A task shows its marks instead of a box")
        XCTAssertFalse(words(app, "](").exists, "A link shows its marks")
        let file = link(app, "ActivityLead.swift")
        XCTAssertTrue(file.exists)
        file.tap()
        XCTAssertEqual(app.state, .runningForeground, "A file opened outside the app")
    }

    @MainActor func testCodeIsCopied() {
        let app = launch("code-16")
        let copy = app.buttons["Copy code"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 10))
        shoot(app, "session-16-code-and-table")
        copy.tap()
        XCTAssertTrue(app.buttons["Copied"].firstMatch.waitForExistence(timeout: 2))
        XCTAssertTrue(app.buttons["Copy code"].firstMatch.waitForExistence(timeout: 5))
    }

    @MainActor func testWideTableOpens() {
        let app = launch("table-17")
        XCTAssertTrue(table(app).waitForExistence(timeout: 10))
        table(app).coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.2)).tap()
        XCTAssertTrue(app.navigationBars["Loader sizes"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Share"].firstMatch.exists)
        shoot(app, "session-17-wide-table")
        app.swipeLeft()
        XCTAssertTrue(app.staticTexts["Row on Home"].firstMatch.isHittable, "The first column went away")
        XCTAssertTrue(app.staticTexts["Checked"].firstMatch.isHittable)
        shoot(app, "session-17-wide-table-scrolled")
        app.navigationBars["Loader sizes"].buttons.firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Loader sizes"].waitForNonExistence(timeout: 5))
    }

    @MainActor func testAnswerBeingWritten() {
        let app = launch("writing-31")
        XCTAssertTrue(words(app, "One thing I noticed").waitForExistence(timeout: 10))
        shoot(app, "session-31-writing")
    }
}
