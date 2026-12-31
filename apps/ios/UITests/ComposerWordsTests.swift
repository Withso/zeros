import XCTest

final class ComposerWordsTests: XCTestCase {
    @MainActor private func launch(_ arguments: String...) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab"] + arguments
        app.launchForTest()
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 20))
        return app
    }

    @MainActor private func shoot(_ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.7))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func field(_ app: XCUIApplication) -> XCUIElement { app.textViews["composer-text"] }

    @MainActor private func words(_ app: XCUIApplication) -> String { field(app).value as? String ?? "" }

    /// The middle of the pill in "change ActivityLead.swift", on the first line.
    @MainActor private func pill(_ app: XCUIApplication) -> XCUICoordinate {
        field(app).coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 150, dy: 12))
    }

    /// Behind the last word.
    @MainActor private func tapTheEnd(_ app: XCUIApplication) {
        field(app).coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
    }

    @MainActor private func delete(_ app: XCUIApplication) { field(app).typeText(XCUIKeyboardKey.delete.rawValue) }

    /// Presses a key of a real keyboard until something came of it: iOS keeps the first ones for its own notice that
    /// there is such a keyboard now.
    @MainActor private func press(_ key: XCUIKeyboardKey, _ modifiers: XCUIElement.KeyModifierFlags = [],
                                  in app: XCUIApplication, until happened: () -> Bool) -> Bool {
        press(key.rawValue, modifiers, in: app, until: happened)
    }

    @MainActor private func press(_ key: String, _ modifiers: XCUIElement.KeyModifierFlags = [],
                                  in app: XCUIApplication, until happened: () -> Bool) -> Bool {
        for _ in 0..<5 {
            app.typeKey(key, modifierFlags: modifiers)
            for _ in 0..<10 {
                if happened() { return true }
                RunLoop.current.run(until: Date().addingTimeInterval(0.1))
            }
        }
        return false
    }

    @MainActor private func heard(_ app: XCUIApplication) -> String { app.staticTexts["lab-heard"].label }

    @MainActor private func says(_ app: XCUIApplication, _ id: String, _ words: String, line: UInt = #line) {
        let said = app.staticTexts.matching(identifier: id)
            .matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        XCTAssertTrue(said.waitForExistence(timeout: 15), app.staticTexts[id].label, line: line)
    }

    @MainActor func testTheDrawings() {
        let app = launch("words-2")
        for (number, name) in [(2, "empty"), (3, "typing"), (4, "six-lines"), (5, "whole-height"), (6, "new-chat"),
                               (12, "word-selected"), (13, "written"), (14, "sentence"), (52, "at"), (56, "folder"),
                               (60, "all-pills"), (61, "pill-selected"), (62, "pill"), (63, "long-name"),
                               (64, "all-selected")] {
            shoot(String(format: "%02d-%@", number, name))
            switch number {
            case 2: XCTAssertEqual(field(app).frame.height, 24, accuracy: 0.5)
            case 4: XCTAssertEqual(field(app).frame.height, 144, accuracy: 0.5)
            case 5: XCTAssertGreaterThan(field(app).frame.height, 200)
            case 60:
                XCTAssertEqual(words(app), "zeros-ui change ActivityLead.swift and everything in Design/ as in #1598, "
                    + "then run /review")
                XCTAssertEqual(field(app).frame.height, 72, accuracy: 0.5)
            default: break
            }
            app.buttons["lab-next"].tap()
        }
    }

    @MainActor func testTheLargestText() {
        let app = launch("words-4", "-UIPreferredContentSizeCategoryName",
                         "UICTContentSizeCategoryAccessibilityXXXL")
        shoot("14-largest-text")
        let card = app.descendants(matching: .any)["words-card"].firstMatch
        XCTAssertTrue(card.exists)
        XCTAssertLessThanOrEqual(card.frame.height, app.frame.height / 2)
        XCTAssertEqual(card.frame.height - field(app).frame.height, 87 - 24, accuracy: 1)
        XCTAssertGreaterThan(field(app).frame.height, 100)
    }

    @MainActor func testDeleteSelectsAPillAndThenTakesIt() {
        let app = launch("words-61")
        XCTAssertEqual(words(app), "change ActivityLead.swift")
        // Typing over a selected pill takes its place; a tap behind it leaves it.
        tapTheEnd(app)
        delete(app)
        XCTAssertEqual(words(app), "change ActivityLead.swift")
        shoot("61-first-delete")
        delete(app)
        XCTAssertEqual(words(app), "change ")
        XCTAssertTrue(press("z", .command, in: app) { words(app) == "change ActivityLead.swift" }, words(app))
        shoot("61-undone")
    }

    @MainActor func testATapSelectsAPillAndAHoldOpensItsMenu() {
        let app = launch("words-62")
        pill(app).tap()
        shoot("61-tapped")
        delete(app)
        XCTAssertEqual(words(app), "change and match the timing")
        XCTAssertTrue(press("z", .command, in: app) {
            words(app) == "change ActivityLead.swift and match the timing"
        }, words(app))
        // The field rises with the keyboard, and the pill would leave the finger.
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        pill(app).press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Copy path"].waitForExistence(timeout: 5))
        shoot("62-menu")
        app.buttons["Remove"].tap()
        XCTAssertTrue(field(app).waitForExistence(timeout: 5))
        XCTAssertEqual(words(app), "change and match the timing")
        shoot("62-removed")
    }

    @MainActor func testARealKeyboard() throws {
        let app = launch("words-try")
        app.buttons["lab-list"].tap()
        guard press(.upArrow, in: app, until: { heard(app).hasSuffix("key up") }) else {
            throw XCTSkip("This simulator has no real keyboard")
        }
        var keys = [(XCUIKeyboardKey.downArrow, "down"), (.tab, "choose")]
        // The simulator of iOS 27 keeps Escape for itself: neither a key command nor a press reaches the app.
        if #unavailable(iOS 27) { keys.append((.escape, "close")) }
        for (key, name) in keys {
            XCTAssertTrue(press(key, in: app) { heard(app).hasSuffix("key " + name) }, name)
        }
        app.buttons["lab-list"].tap()
        app.typeText("one")
        app.typeKey(.return, modifierFlags: .shift)
        app.typeText("two")
        says(app, "lab-sent", "one\ntwo")
        XCTAssertTrue(press(.return, in: app) { heard(app).hasSuffix("key send") })
        says(app, "lab-sent", "one\ntwo")
        shoot("13-keys")
    }

    /// The return key on the screen makes a new line, also while a list is open.
    @MainActor func testTheKeyOnTheScreen() throws {
        let app = launch("words-try")
        let key = app.keyboards.buttons.matching(NSPredicate(format: "identifier == 'Return' OR label ==[c] 'return'"))
            .firstMatch
        guard key.waitForExistence(timeout: 5) else { throw XCTSkip("This simulator shows no keyboard") }
        app.typeText("one")
        key.tap()
        app.typeText("two")
        says(app, "lab-sent", "one\ntwo")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'key '")).firstMatch.exists)
    }

    @MainActor func testAPillFromTheListAndUndo() {
        let app = launch("words-try")
        app.typeText("look at @act")
        app.buttons["lab-pill"].tap()
        says(app, "lab-sent", "look at `apps/ios/App/Design/ActivityLead.swift` ")
        app.typeText("now")
        says(app, "lab-sent", "ActivityLead.swift` now")
        shoot("52-pill-from-the-list")
        // UIKit takes typed words back piece by piece.
        for _ in 0..<12 where !words(app).contains("@act") { app.typeKey("z", modifierFlags: .command) }
        XCTAssertTrue(words(app).hasPrefix("look at @act"), words(app))
    }

    @MainActor func testCopyingAndPasting() {
        let app = launch("words-64")
        // iOS may keep the first keys for its notice about the keyboard, and copying twice is copying once.
        for _ in 0..<3 {
            app.typeKey("c", modifierFlags: .command)
            RunLoop.current.run(until: Date().addingTimeInterval(1))
        }
        tapTheEnd(app)
        app.typeKey("v", modifierFlags: .command)
        XCTAssertEqual(words(app), "change ActivityLead.swift and match the timing"
            + "change ActivityLead.swift and match the timing")
        shoot("64-pasted")
        app.typeKey("a", modifierFlags: .command)
        field(app).coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 40, dy: 12)).tap()
        shoot("64-menu")
    }

    @MainActor func testAPictureAndALongTextArePassedOn() {
        let app = launch("words-try")
        app.buttons["lab-picture"].tap()
        field(app).press(forDuration: 1.2)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        shoot("12-paste")
        paste.tap()
        says(app, "lab-heard", "pastes 1")
        app.buttons["lab-long"].tap()
        XCTAssertTrue(press("v", .command, in: app) { heard(app).contains("long 3500") }, heard(app))
        XCTAssertEqual(words(app), "")
    }
}
