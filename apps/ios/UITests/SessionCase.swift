import XCTest

/// What every test of the session screens starts from: the app opened in a `SessionSample`, and pictures named after
/// the approved frame they should match, such as `session-45-question` or `composer-34-photo`.
class SessionCase: XCTestCase {
    @MainActor func launch(_ sample: String = "finished", _ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-new-session", "-session-sample", sample] + arguments
        app.launch()
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15), "The sample’s chat didn’t open")
        return app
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
        XCTAssertFalse(app.buttons["session-switcher"].exists, "Today’s screen opened instead of the new one")
    }
}
