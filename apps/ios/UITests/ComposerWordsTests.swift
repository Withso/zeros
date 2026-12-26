import XCTest

final class ComposerWordsTests: XCTestCase {
    @MainActor private func launch(_ arguments: String...) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab"] + arguments
        app.launch()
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

    @MainActor private func says(_ app: XCUIApplication, _ id: String, _ words: String, line: UInt = #line) {
        let said = app.staticTexts.matching(identifier: id)
            .matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        XCTAssertTrue(said.waitForExistence(timeout: 5), app.staticTexts[id].label, line: line)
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
                         "UICTContentSizeCategoryAccessibilityExtraExtraExtraLarge")
        shoot("14-largest-text")
        XCTAssertLessThanOrEqual(field(app).frame.height, app.frame.height / 2 - 73)
        XCTAssertGreaterThan(field(app).frame.height, 100)
    }

    @MainActor func testDeleteSelectsAPillAndThenTakesIt() {
        let app = launch("words-61")
        XCTAssertEqual(words(app), "change ActivityLead.swift")
        // Typing over a selected pill takes its place; the arrow leaves it.
        app.typeKey(.rightArrow, modifierFlags: [])
        app.typeKey(.delete, modifierFlags: [])
        XCTAssertEqual(words(app), "change ActivityLead.swift")
        shoot("61-first-delete")
        app.typeKey(.delete, modifierFlags: [])
        XCTAssertEqual(words(app).trimmingCharacters(in: .whitespaces), "change")
        app.typeKey("z", modifierFlags: .command)
        XCTAssertEqual(words(app), "change ActivityLead.swift")
        shoot("61-undone")
    }

    @MainActor func testATapSelectsAPillAndAHoldOpensItsMenu() {
        let app = launch("words-62")
        pill(app).tap()
        shoot("61-tapped")
        app.typeKey(.delete, modifierFlags: [])
        // iOS may take one of the two spaces along.
        XCTAssertEqual(words(app).replacingOccurrences(of: "  ", with: " "), "change and match the timing")
        app.typeKey("z", modifierFlags: .command)
        XCTAssertEqual(words(app), "change ActivityLead.swift and match the timing")
        pill(app).press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Copy path"].waitForExistence(timeout: 5))
        shoot("62-menu")
        app.buttons["Remove"].tap()
        XCTAssertTrue(field(app).waitForExistence(timeout: 5))
        XCTAssertEqual(words(app), "change  and match the timing")
        shoot("62-removed")
    }

    @MainActor func testARealKeyboard() {
        let app = launch("words-try")
        app.typeText("one")
        app.typeKey(.return, modifierFlags: .shift)
        app.typeText("two")
        says(app, "lab-sent", "one\ntwo")
        app.typeKey(.return, modifierFlags: [])
        says(app, "lab-heard", "key send")
        app.buttons["lab-list"].tap()
        for (key, heard) in [(XCUIKeyboardKey.upArrow, "up"), (.downArrow, "down"), (.tab, "choose"),
                             (.escape, "close")] {
            app.typeKey(key, modifierFlags: [])
            says(app, "lab-heard", "key " + heard)
        }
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
        for _ in 0..<3 where !words(app).contains("@act") { app.typeKey("z", modifierFlags: .command) }
        XCTAssertTrue(words(app).hasPrefix("look at @act"), words(app))
    }

    @MainActor func testCopyingAndPasting() {
        let app = launch("words-64")
        app.typeKey("c", modifierFlags: .command)
        app.typeKey(.rightArrow, modifierFlags: [])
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
        app.typeKey("v", modifierFlags: .command)
        says(app, "lab-heard", "long 3500")
        XCTAssertEqual(words(app), "")
    }
}
