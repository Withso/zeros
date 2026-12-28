import XCTest

/// Adding something to a message: the + menu, the lines, the chats and Apple's Paste button.
final class ComposerAddTests: XCTestCase {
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

    /// What the last choice led to.
    @MainActor private func said(_ app: XCUIApplication, _ words: String) -> Bool {
        let said = app.descendants(matching: .any)["lab-said"]
        let end = Date().addingTimeInterval(5)
        while Date() < end, said.label != words { RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        return said.label == words
    }

    @MainActor func testTheAddMenu() {
        var app = launch("add-15")
        let add = app.buttons["composer-add"]
        XCTAssertTrue(add.waitForExistence(timeout: 20))
        XCTAssertGreaterThanOrEqual(add.frame.height, 44)
        let rows = [("Photos", "photos"), ("Camera", "camera"), ("Files", "files"), ("Another chat", "chat"),
                    ("File from the repository", "repository"), ("Pull request", "pull request"),
                    ("Commands and skills", "commands")]
        add.tap()
        XCTAssertTrue(app.buttons["Photos"].waitForExistence(timeout: 5))
        // From top to bottom as drawn, although the menu opens upwards.
        let tops = rows.map { app.buttons[$0.0].frame.minY }
        XCTAssertEqual(tops, tops.sorted())
        shoot("15-add-menu")
        for (index, row) in rows.enumerated() {
            if index > 0 { add.tap() }
            XCTAssertTrue(app.buttons[row.0].waitForExistence(timeout: 5), row.0)
            app.buttons[row.0].tap()
            XCTAssertTrue(said(app, row.1), row.0)
        }

        app = launch("add-15-none")
        XCTAssertTrue(app.buttons["composer-add"].waitForExistence(timeout: 20))
        app.buttons["composer-add"].tap()
        XCTAssertTrue(app.buttons["Files"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Camera"].exists)
    }

    @MainActor func testTheCameraIsOff() {
        let app = launch("add-19")
        let line = app.staticTexts["composer-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 20))
        XCTAssertEqual(line.label, "The camera is off for Zeros")
        shoot("19-camera-off")
        app.buttons["Settings"].tap()
        let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
        XCTAssertTrue(settings.wait(for: .runningForeground, timeout: 15))
        app.activate()
        let field = app.textFields["lab-field"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("a")
        XCTAssertTrue(line.waitForNonExistence(timeout: 5))
        settings.terminate()
    }

    @MainActor func testTooManyAtOnce() {
        let app = launch("add-50")
        let line = app.staticTexts["composer-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 20))
        XCTAssertEqual(line.label, "100 files fit in one message. 12 were left out.")
        shoot("50-too-many")
    }

    /// Apple's browser is empty on a simulator, so this only sees it come.
    @MainActor func testTheFilesOpen() {
        let app = launch("add-20")
        let add = app.buttons["composer-add"]
        XCTAssertTrue(add.waitForExistence(timeout: 20))
        let end = Date().addingTimeInterval(10)
        while Date() < end, add.isHittable { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertFalse(add.isHittable)
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        shoot("20-files")
    }

    @MainActor func testAddingChats() {
        let app = launch("add-21")
        let bar = app.buttons["chat-Bottom bar"], parity = app.buttons["chat-Parity executor"]
        let docs = app.buttons["chat-Docs cleanup"], done = app.buttons["chats-done"]
        XCTAssertTrue(bar.waitForExistence(timeout: 20))
        XCTAssertFalse(done.isEnabled)
        XCTAssertTrue(bar.label.contains("Yesterday"), bar.label)
        XCTAssertTrue(parity.label.contains("zeros · 2 hours ago"), parity.label)
        bar.tap()
        parity.tap()
        XCTAssertTrue(bar.isSelected && parity.isSelected)
        shoot("21-add-a-chat")
        // A second tap takes one out again.
        docs.tap()
        XCTAssertTrue(docs.isSelected)
        docs.tap()
        XCTAssertFalse(docs.isSelected)

        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("notes")
        XCTAssertTrue(bar.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["chat-Release notes"].exists)
        shoot("21-search")
        app.buttons["chat-Release notes"].tap()
        XCTAssertTrue(done.isEnabled)
        done.tap()
        XCTAssertTrue(said(app, "chats Bottom bar, Parity executor, Release notes"))
    }

    @MainActor func testTheCopiedPictureIsOffered() {
        var app = launch("add-25")
        let paste = app.descendants(matching: .any)["Paste"].firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 20))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(paste.waitForExistence(timeout: 5), "The unused picture is still copied")
        shoot("25-paste")
        paste.tap()
        XCTAssertTrue(said(app, "pasted 1"))
        XCTAssertTrue(paste.waitForNonExistence(timeout: 5))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertFalse(paste.exists)

        app = launch("add-25")
        let offered = app.descendants(matching: .any)["Paste"].firstMatch
        XCTAssertTrue(offered.waitForExistence(timeout: 20))
        app.textFields["lab-field"].tap()
        app.textFields["lab-field"].typeText("a")
        XCTAssertTrue(offered.waitForNonExistence(timeout: 5))
    }
}
