import XCTest

/// The share extension's small sheet with made-up chats. The extension itself is tried in ShareExtension/UITests.
final class ComposerShareTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ name: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", name]
        app.launchForTest()
        XCTAssertTrue(app.buttons["share-send"].waitForExistence(timeout: 20))
        return app
    }

    @MainActor private func shoot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-32-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func chat(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(identifier: "share-chat")
            .matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
    }

    @MainActor func testAPictureWithWordsGoesIntoTheChatYouPick() {
        let app = launch("share-32")
        XCTAssertTrue(app.staticTexts["Add to a chat"].exists)
        XCTAssertTrue(chat("Working rows", in: app).isSelected)
        XCTAssertTrue(chat("Parity executor", in: app).label.contains("2 hours ago"))
        shoot("sheet")

        chat("Bottom bar", in: app).tap()
        XCTAssertTrue(chat("Bottom bar", in: app).isSelected)
        XCTAssertFalse(chat("Working rows", in: app).isSelected)

        let words = app.descendants(matching: .any)["share-words"].firstMatch
        words.tap()
        words.typeText("look")
        shoot("words")
        app.buttons["share-send"].tap()
        let sent = app.staticTexts["lab-sent"]
        XCTAssertTrue(sent.waitForExistence(timeout: 5))
        XCTAssertEqual(sent.label.lowercased(), "bottom bar: look, 1 file")
    }

    @MainActor func testSearchFindsAChat() {
        let app = launch("share-32")
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("parity")
        XCTAssertTrue(chat("Bottom bar", in: app).waitForNonExistence(timeout: 5))
        chat("Parity executor", in: app).tap()
        XCTAssertTrue(chat("Parity executor", in: app).isSelected)
        shoot("search")
        app.buttons["share-send"].tap()
        XCTAssertTrue(app.staticTexts["lab-sent"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["lab-sent"].label, "Parity executor: , 1 file")
    }

    @MainActor func testSendWaitsForAFileAndLeavesOutWhatCantGo() {
        let app = launch("share-32-tiles")
        XCTAssertTrue(app.buttons["Remove notes.pdf"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["share-send"].isEnabled)
        shoot("tiles")
        let film = app.buttons["Remove film.mov"]
        for _ in 0..<4 where !film.isShown { app.descendants(matching: .any)["share-tile"].firstMatch.swipeLeft() }
        shoot("tiles-end")
        film.tap()
        XCTAssertTrue(film.waitForNonExistence(timeout: 5))
        app.buttons["share-send"].tap()
        XCTAssertTrue(app.staticTexts["lab-sent"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["lab-sent"].label, "Working rows: , 2 file")
    }
}
