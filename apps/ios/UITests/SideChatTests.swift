import XCTest

final class SideChatTests: SessionAsksCase {
    @MainActor func testTheFirstMessageGoesAfterALongConversation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-long-side-chat"]
        app.launchForTest()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 15))
        press(workspace)
        press(app.buttons["session-title"].firstMatch)
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch)
        let answer = words(app, "The notebook is ready.")
        XCTAssertTrue(answer.waitForExistence(timeout: 15))
        hold(answer)
        press(app.buttons["Side chat from here"])
        XCTAssertTrue(answer.waitForNonExistence(timeout: 10))
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type("Show the examples", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        let message = element(app, "message-text")
        XCTAssertTrue(eventually(10) { message.exists || words(app, "This message is too long to send.").exists })
        shoot(app, "side-chat-first-message")
        XCTAssertFalse(words(app, "This message is too long to send.").exists)
        XCTAssertTrue(message.label.contains("Show the examples"))
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
    }
}
