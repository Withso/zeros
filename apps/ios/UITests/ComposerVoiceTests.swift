import XCTest

/// Speaking into the message field, with a made-up voice: a simulator hears nothing.
final class ComposerVoiceTests: XCTestCase {
    @MainActor private func launch(_ name: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", name]
        app.launchForTest()
        return app
    }

    @MainActor private func shoot(_ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func words(_ app: XCUIApplication) -> XCUIElement { app.staticTexts["dictation-words"] }
    @MainActor private func line(_ app: XCUIApplication) -> XCUIElement { app.staticTexts["composer-line"] }
    @MainActor private func field(_ app: XCUIApplication) -> XCUIElement { app.textFields["lab-field"] }

    @MainActor private func wait(_ seconds: TimeInterval = 10, for condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return condition()
    }

    @MainActor func testTheInlineDictationField() {
        var app = launch("voice-76")
        let cancel = app.buttons["dictation-cancel"], done = app.buttons["dictation-done"]
        XCTAssertTrue(words(app).waitForExistence(timeout: 20))
        XCTAssertEqual(words(app).label, "Yes, switch them, and make the timing match the Mac")
        XCTAssertTrue(cancel.isHittable && done.isHittable)
        XCTAssertGreaterThanOrEqual(cancel.frame.height, 44)
        XCTAssertGreaterThanOrEqual(done.frame.height, 44)
        XCTAssertEqual(cancel.frame.midX, 40, accuracy: 1)
        XCTAssertEqual(done.frame.midX, app.frame.width - 40, accuracy: 1)
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.staticTexts["dictation-words"].exists)
        XCTAssertTrue(composer.buttons["dictation-done"].exists)
        XCTAssertLessThan(words(app).frame.maxY, cancel.frame.minY)
        shoot("76-dictation")

        app = launch("voice-77")
        XCTAssertTrue(app.descendants(matching: .any)["dictation-loader"].waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["dictation-done"].exists)
        XCTAssertTrue(app.buttons["dictation-cancel"].isHittable)
        shoot("77-words-arrive")

        app = launch("voice-78")
        XCTAssertTrue(words(app).waitForExistence(timeout: 20))
        XCTAssertEqual(words(app).label, "match this layout, and keep our colours but make the")
        shoot("78-started-message")
    }

    /// The cursor stands behind "match this layout,". The tick puts the words there and sends nothing; the × leaves the
    /// message as it was.
    @MainActor func testSpokenWordsGoToTheCursor() {
        let app = launch("voice-talk")
        XCTAssertTrue(field(app).waitForExistence(timeout: 20))
        let started = field(app).value as? String
        XCTAssertEqual(started, "match this layout, please")
        func startSpeaking() {
            let mic = app.buttons["lab-speak"]
            XCTAssertTrue(wait { field(app).isShown && mic.isShown && mic.isEnabled })
            waitUntilStill(mic)
            mic.tap()
        }

        startSpeaking()
        XCTAssertTrue(wait { words(app).exists && words(app).label.contains("yes, switch") }, words(app).debugDescription)
        app.buttons["dictation-cancel"].tap()
        XCTAssertTrue(field(app).waitForExistence(timeout: 5))
        XCTAssertEqual(field(app).value as? String, started)

        startSpeaking()
        XCTAssertTrue(wait { words(app).exists && words(app).label.contains("yes, switch them, and make") })
        XCTAssertTrue(words(app).label.hasPrefix("match this layout, yes, switch them, and make"))
        XCTAssertTrue(words(app).label.hasSuffix(" please"), words(app).label)
        shoot("78-speaking")
        app.buttons["dictation-done"].tap()
        XCTAssertTrue(field(app).waitForExistence(timeout: 5))
        let written = field(app).value as? String ?? ""
        XCTAssertTrue(written.hasPrefix("match this layout, yes, switch them, and make"), written)
        XCTAssertTrue(written.hasSuffix(" please"), written)
        shoot("77-words-in-the-field")
    }

    @MainActor func testItStopsByItselfWhenNothingIsHeard() {
        let app = launch("voice-quiet")
        XCTAssertTrue(app.buttons["lab-speak"].waitForExistence(timeout: 20))
        app.buttons["lab-speak"].tap()
        XCTAssertTrue(app.buttons["dictation-done"].waitForExistence(timeout: 5))
        XCTAssertTrue(line(app).waitForExistence(timeout: 10))
        XCTAssertEqual(line(app).label, "Nothing heard")
        XCTAssertEqual(field(app).value as? String, "match this layout, please")
        shoot("79-nothing-heard-by-itself")
        app.buttons["Try again"].tap()
        XCTAssertTrue(app.buttons["dictation-done"].waitForExistence(timeout: 5))
        XCTAssertTrue(line(app).waitForExistence(timeout: 10))
        field(app).tap()
        field(app).typeText("a")
        XCTAssertTrue(line(app).waitForNonExistence(timeout: 5))
    }

    @MainActor func testTheLinesAboveTheField() {
        var app = launch("voice-79")
        XCTAssertTrue(line(app).waitForExistence(timeout: 20))
        XCTAssertEqual(line(app).label, "Nothing heard")
        XCTAssertGreaterThanOrEqual(app.buttons["Try again"].frame.height, 44)
        shoot("79-nothing-heard")

        app = launch("voice-81")
        XCTAssertTrue(line(app).waitForExistence(timeout: 20))
        XCTAssertEqual(line(app).label, "Dictation can’t start right now")
        shoot("81-cannot-start")
        app.buttons["Try again"].tap()
        XCTAssertTrue(line(app).waitForNonExistence(timeout: 5))

        app = launch("voice-80")
        XCTAssertTrue(line(app).waitForExistence(timeout: 20))
        XCTAssertEqual(line(app).label, "The microphone is off for Zeros")
        shoot("80-microphone-off")
        app.buttons["Settings"].tap()
        let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
        XCTAssertTrue(settings.wait(for: .runningForeground, timeout: 15))
        settings.terminate()
    }
}
