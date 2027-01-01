import XCTest

final class SideChatTests: SessionAsksCase {
    @MainActor func testTheFirstMessageGoesAfterALongConversation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        // Keep the accepted turn running while we verify Stop in the destination.
        app.launchArguments = ["-fixture-account", "-fixture-long-side-chat", "-fixture-stop-pending", "-fixture-working-after-send"]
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
        XCTAssertTrue(app.textViews["workspace-draft"].waitForExistence(timeout: 5))
        XCTAssertTrue(answer.waitForNonExistence(timeout: 10))
        XCTAssertFalse(element(app, "message-text").exists)
        XCTAssertEqual(app.buttons.matching(identifier: "new-chat-context-remove").count, 1)
        type("Show the examples", into: app.textViews["workspace-draft"])
        XCTAssertTrue(eventually { app.buttons["create-workspace"].isEnabled })
        press(app.buttons["create-workspace"])
        let message = element(app, "message-text")
        XCTAssertTrue(eventually(10) { message.exists || words(app, "This message is too long to send.").exists })
        XCTAssertTrue(eventually { message.exists && message.label.contains("Show the examples") })
        XCTAssertTrue(answer.waitForNonExistence(timeout: 5))
        shoot(app, "side-chat-first-message")
        XCTAssertFalse(words(app, "This message is too long to send.").exists)
        XCTAssertTrue(message.label.contains("Show the examples"))
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
    }
}
