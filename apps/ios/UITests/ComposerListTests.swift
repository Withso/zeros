import XCTest

/// The list above the field for "@", "/" and "#", on the field itself.
final class ComposerListTests: XCTestCase {
    @MainActor private func launch(_ sample: String) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", sample]
        app.launchForTest()
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 20))
        return app
    }

    @MainActor private func shoot(_ name: String) {
        // The rows fade in, and the keyboard comes up.
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(identifier: "composer-list-row")
    }

    /// Waits until the rows are these, from top to bottom, by the beginnings of what VoiceOver says.
    @MainActor private func expect(_ names: [String], _ app: XCUIApplication, line: UInt = #line) {
        var found: [String] = []
        for _ in 0..<50 {
            found = rows(app).allElementsBoundByIndex.map(\.label)
            if found.count == names.count, zip(found, names).allSatisfy({ $0.hasPrefix($1) }) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        XCTFail("\(found) instead of \(names)", line: line)
    }

    /// Types at the end of the words, where a tap at the field's far end puts the cursor.
    @MainActor private func type(_ words: String, _ app: XCUIApplication) {
        let field = app.textViews["composer-text"]
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
        field.typeText(words)
    }

    /// Taps a row once it stands still: the list moves with the keyboard and with each letter.
    @MainActor private func choose(_ row: XCUIElement) {
        var before = CGRect.null
        for _ in 0..<30 {
            let now = row.frame
            if now == before { break }
            before = now
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        }
        row.tap()
    }

    @MainActor private func sent(_ app: XCUIApplication) -> String { app.staticTexts["lab-sent"].label }

    @MainActor func testAFileBecomesAPill() {
        let app = launch("list-52")
        expect(["puzzle-motion.ts", "puzzle/", "PuzzleGlyph.swift", "puzzle-vectors.json"], app)
        let all = rows(app).allElementsBoundByIndex
        XCTAssertEqual(all.map(\.isSelected), [false, false, false, true])
        XCTAssertEqual(all.map(\.frame.minY), all.map(\.frame.minY).sorted())
        for row in all { XCTAssertEqual(row.frame.height, 44, accuracy: 0.5) }
        XCTAssertLessThan(all[3].frame.maxY, app.textViews["composer-text"].frame.minY)
        shoot("composer-52-files")

        type("zleg", app)
        expect(["PuzzleGlyph.swift"], app)
        choose(rows(app).firstMatch)
        XCTAssertTrue(rows(app).firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(sent(app).hasSuffix("and `apps/ios/App/Design/PuzzleGlyph.swift` ")
                        || sent(app).hasSuffix("and `apps/ios/App/Design/PuzzleGlyph.swift`"), sent(app))

        // A folder ends with a slash.
        type("@puzzle", app)
        choose(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'puzzle/'")).firstMatch)
        XCTAssertTrue(sent(app).contains("`Mac/desktop/src/renderer/shared/puzzle/`"), sent(app))
    }

    @MainActor func testRestingLinesWhileTheListLoads() {
        let app = launch("list-53")
        XCTAssertTrue(app.descendants(matching: .any)["Loading files"].firstMatch.waitForExistence(timeout: 10))
        shoot("composer-53-loading")
        // You can go on typing.
        type("z ok", app)
        XCTAssertTrue(app.descendants(matching: .any)["Loading files"].firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertEqual(sent(app), "change @puzz ok")
    }

    @MainActor func testASpaceClosesAListWithoutMatches() {
        let app = launch("list-54")
        let line = app.staticTexts["composer-list-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        XCTAssertEqual(line.label, "No matches")
        shoot("composer-54-nothing")
        type(" now", app)
        XCTAssertTrue(line.waitForNonExistence(timeout: 5))
        XCTAssertEqual(sent(app), "change @puzzel now")
    }

    @MainActor func testTryAgain() {
        let app = launch("list-55")
        let line = app.staticTexts["composer-list-line"]
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        XCTAssertEqual(line.label, "Couldn’t load files")
        shoot("composer-55-failed")
        app.buttons["composer-list-retry"].tap()
        expect(["puzzle-motion.ts", "puzzle/", "PuzzleGlyph.swift", "puzzle-vectors.json"], app)
        XCTAssertFalse(line.exists)
    }

    @MainActor func testCommandsAndWhatTheyDo() {
        let app = launch("list-57")
        expect(["/pr-comments", "/cost", "/context", "/compact"], app)
        XCTAssertTrue(rows(app).element(boundBy: 3).isSelected)
        for tab in ["All", "Commands", "Skills"] {
            XCTAssertFalse(app.buttons["composer-list-tab-" + tab].exists)
        }
        shoot("composer-57-commands")
        for (index, detail) in [(1, "What this chat has used"), (2, "What fills the model’s memory"),
                                (3, "Make room in a long chat")] {
            let row = rows(app).element(boundBy: index)
            XCTAssertTrue(row.label.contains(detail))
            XCTAssertEqual(row.frame.height, 44, accuracy: 0.5)
            XCTAssertTrue(row.isHittable)
        }

        let line = app.staticTexts["composer-list-line"]
        type("x", app)
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertEqual(line.label, "No commands match")
        shoot("composer-54-no-commands")

        type(XCUIKeyboardKey.delete.rawValue, app)
        expect(["/pr-comments", "/cost", "/context", "/compact"], app)
        choose(rows(app).element(boundBy: 3))
        XCTAssertTrue(rows(app).firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(sent(app).hasPrefix("/compact"), sent(app))
        XCTAssertEqual(app.staticTexts["lab-action"].exists, false)
        type("then /compact", app)
        expect(["/compact"], app)
        choose(rows(app).firstMatch)
        XCTAssertTrue(rows(app).firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertEqual(sent(app).trimmingCharacters(in: .whitespaces), "/compact then /compact")
        XCTAssertFalse(app.staticTexts["lab-action"].exists)
    }

    @MainActor func testASkillBecomesAPill() {
        let app = launch("list-58")
        expect(["zeros-workspaces", "zeros-ui"], app)
        XCTAssertFalse(app.buttons["composer-list-tab-Skills"].exists)
        shoot("composer-58-skills")
        choose(rows(app).element(boundBy: 1))
        XCTAssertTrue(rows(app).firstMatch.waitForNonExistence(timeout: 5))
        type("check it", app)
        XCTAssertEqual(sent(app), "/zeros-ui check it")
    }

    @MainActor func testAPullRequestBecomesAPill() {
        let app = launch("list-59")
        expect(["#1602 Icons on Home", "#1604 Bottom bar on iPad", "#1611 Icons in the menu"], app)
        let all = rows(app).allElementsBoundByIndex
        for (row, word) in zip(all, ["Merged", "Open", "Open"]) {
            XCTAssertTrue(row.label.hasSuffix(word), row.label)
            XCTAssertEqual(row.frame.height, 44, accuracy: 0.5)
        }
        XCTAssertTrue(all[2].isSelected)
        shoot("composer-59-pull-requests")
        choose(rows(app).element(boundBy: 2))
        XCTAssertTrue(rows(app).firstMatch.waitForNonExistence(timeout: 5))
        type("and go", app)
        XCTAssertEqual(sent(app), "take the icons from #1611 and go")
    }
}
