import XCTest

final class ContextKeptTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-context-kept"] + arguments
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15))
        return app
    }

    @MainActor func testReadingSurvivesClosingTheSheetWhileIdle() {
        let app = open()
        for visit in 1...2 {
            press(app.buttons["More"].firstMatch)
            openDetailsMenu(app)
            press(app.buttons["Context and limits"].firstMatch)
            let usage = element(app, "context-chat")
            XCTAssertTrue(eventually(10) { usage.exists && usage.label.contains("62%") }, "Missing usage on visit \(visit)")
            if visit == 2 { shoot(app, "composer-74-kept", settled: usage) }
            press(app.buttons["Close"].firstMatch)
            XCTAssertTrue(usage.waitForNonExistence(timeout: 5))
        }
    }
}
