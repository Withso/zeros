import XCTest

/// What every test of the session screens starts from: the app opened in a `SessionSample`, and pictures named after
/// the approved frame they should match, such as `session-45-question` or `composer-34-photo`.
class SessionCase: XCTestCase {
    @MainActor func launch(_ sample: String = "finished", _ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-session-sample", sample] + arguments
        app.launchForTest()
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15), "The sample’s chat didn’t open")
        return app
    }

    @MainActor func openDetailsMenu(_ app: XCUIApplication) {
        let details = app.buttons["Details"].firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 5))
        for _ in 0..<4 where !details.isHittable { app.collectionViews.firstMatch.swipeUp() }
        details.tap()
        XCTAssertTrue(app.buttons["Tools"].firstMatch.waitForExistence(timeout: 5))
    }

    /// Keeps a picture of the screen once `element` stands still, or after a short pause.
    @MainActor func shoot(_ app: XCUIApplication, _ name: String, settled element: XCUIElement? = nil) {
        if let element {
            var last = CGRect.null
            let deadline = Date().addingTimeInterval(5)
            while Date() < deadline, element.exists {
                let frame = element.frame
                if frame == last { break }
                last = frame
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
            }
        } else {
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "tour-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

final class SessionFrameTests: SessionCase {
    @MainActor func testFinishedChatOpens() {
        let app = launch()
        shoot(app, "session-01-chat")
    }

    /// Session 13: a workspace opens on its chat, and one swipe from the left edge is Home again.
    @MainActor func testHomeOpensTheChatAndSwipesBack() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launchForTest()
        let row = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        for _ in 1...2 {
            row.tap()
            XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 10), "The chat didn’t open")
            XCTAssertFalse(row.isHittable)
            let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
            XCTAssertTrue(row.waitForExistence(timeout: 10), "The swipe didn’t lead straight to Home")
        }
        shoot(app, "session-13-home-after-the-swipe")
    }
}
