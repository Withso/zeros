import XCTest

final class QuoteBackTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testTapQuoteReturnsToTheAnswer() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-quote-back"]
        app.launch()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        let end = words(app, "End of the answer.")
        XCTAssertTrue(end.waitForExistence(timeout: 15))
        hold(end)
        press(app.buttons["Select text"].firstMatch)
        let view = app.textViews["select-text"]
        XCTAssertTrue(view.waitForExistence(timeout: 5))
        let title = app.staticTexts["Select text"].firstMatch
        let add = words(app, "Add to chat")
        let copy = app.menuItems["Copy"].firstMatch
        for below in [95.0, 125, 65] {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 115, dy: title.frame.midY + below)).press(forDuration: 1)
            if copy.waitForExistence(timeout: 2) || add.exists { break }
        }
        for _ in 0..<3 where !add.waitForExistence(timeout: 1) { press(app.buttons["Forward"].firstMatch) }
        press(add)
        let tile = element(app, "composer-tile")
        XCTAssertTrue(eventually(12) { tile.exists && tile.value as? String == "Quote from this chat" })
        let start = words(app, "Beginning of the answer.")
        XCTAssertFalse(start.isHittable)
        press(tile)
        XCTAssertTrue(eventually { start.isHittable }, "Opening the quote left its answer offscreen")
        XCTAssertTrue(tile.isHittable)
        shoot(app, "composer-22-quote-back", settled: start)
    }
}
