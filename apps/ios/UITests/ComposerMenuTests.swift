import XCTest

/// The model's menu, Plan, and the sheets from "⋯", on samples with the drawings' content.
final class ComposerMenuTests: XCTestCase {
    @MainActor private func launch(_ name: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", name]
        app.launchForTest()
        return app
    }

    @MainActor private func shoot(_ name: String) {
        // Long enough for Apple's menus and sheets to stand still.
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func eventually(_ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return condition()
    }

    /// The name beside +, which opens the menu.
    @MainActor private func model(_ app: XCUIApplication) -> XCUIElement { app.buttons["model-menu"] }

    @MainActor private func shows(_ app: XCUIApplication, _ name: String) -> Bool {
        eventually { model(app).value as? String == name }
    }

    /// A row of the open menu, by its words alone: the button behind it says the model's name too.
    @MainActor private func item(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", words)).firstMatch
    }

    @MainActor private func openMenu(_ app: XCUIApplication) {
        XCTAssertTrue(model(app).waitForExistence(timeout: 20))
        model(app).tap()
        XCTAssertTrue(item(app, "Opus 5.6").waitForExistence(timeout: 5), "The menu didn't open")
    }

    /// Goes one step deeper, or back with the same title.
    @MainActor private func turn(_ app: XCUIApplication, _ page: String) {
        let row = item(app, page)
        XCTAssertTrue(row.waitForExistence(timeout: 5), page)
        row.tap()
    }

    /// A row with a line below its name: iOS reads both.
    @MainActor private func row(_ app: XCUIApplication, _ name: String, _ line: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", name, line)).firstMatch
    }

    @MainActor private func closeMenu(_ app: XCUIApplication, showing row: XCUIElement) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.2)).tap()
        XCTAssertTrue(row.waitForNonExistence(timeout: 5), "The menu didn't close")
    }

    @MainActor func testChoosingAModel() {
        let app = launch("menu-65")
        openMenu(app)
        XCTAssertGreaterThanOrEqual(model(app).frame.height, 44)
        let titles = ["Fable 5.2", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Other agents", "Effort", "Fast", "Mode"]
        let rows = titles.map { item(app, $0) }
        for (title, row) in zip(titles, rows) { XCTAssertTrue(row.exists, title) }
        XCTAssertEqual(rows.map(\.frame.minY), rows.map(\.frame.minY).sorted(), "Not in the drawing's order")
        XCTAssertTrue(app.staticTexts["Claude Code"].exists)
        XCTAssertTrue(rows[1].isSelected && !rows[2].isSelected)
        shoot("65-agent-and-model")
        rows[2].tap()
        XCTAssertTrue(item(app, "Effort").waitForNonExistence(timeout: 5), "A model closes the menu")
        XCTAssertTrue(shows(app, "Sonnet 5.6"))
        shoot("65-another-model")
    }

    @MainActor func testEffortStaysOpenWhileYouChoose() {
        let app = launch("menu-66")
        openMenu(app)
        turn(app, "Effort")
        let high = item(app, "High"), max = item(app, "Max")
        XCTAssertTrue(high.waitForExistence(timeout: 5))
        XCTAssertTrue(high.isSelected && !max.isSelected)
        shoot("66-effort")
        max.tap()
        XCTAssertTrue(eventually { max.isShown && max.isSelected && !high.isSelected })
        item(app, "Low").tap()
        XCTAssertTrue(eventually { item(app, "Low").isSelected && !max.isSelected })
        XCTAssertTrue(shows(app, "Opus 5.6"), "The field shows nothing new")
        shoot("66-effort-chosen")
        closeMenu(app, showing: max)
        // What was chosen in the open menu is there the next time.
        openMenu(app)
        turn(app, "Effort")
        XCTAssertTrue(eventually { item(app, "Low").isSelected })
    }

    @MainActor func testFastHasAFlashBesideTheName() {
        let app = launch("menu-67")
        XCTAssertTrue(model(app).waitForExistence(timeout: 20))
        XCTAssertTrue(shows(app, "Opus 5.6, Fast"))
        openMenu(app)
        turn(app, "Fast")
        let normal = item(app, "Normal"), fast = row(app, "Fast", "Uses more of your plan")
        XCTAssertTrue(normal.waitForExistence(timeout: 5))
        XCTAssertTrue(fast.isSelected && !normal.isSelected)
        shoot("67-fast")
        normal.tap()
        XCTAssertTrue(eventually { normal.isShown && normal.isSelected && !fast.isSelected })
        XCTAssertTrue(shows(app, "Opus 5.6"))
        shoot("67-normal")
    }

    @MainActor func testPlanOnAndOff() {
        let app = launch("menu-68")
        let chip = app.buttons["plan-chip"]
        openMenu(app)
        turn(app, "Mode")
        let access = item(app, "Full access"), plan = item(app, "Plan")
        XCTAssertTrue(access.waitForExistence(timeout: 5))
        XCTAssertTrue(access.isSelected && !plan.isSelected && !chip.exists)
        shoot("68-full-access-or-plan")
        plan.tap()
        XCTAssertTrue(eventually { plan.isShown && plan.isSelected && !access.isSelected })
        closeMenu(app, showing: access)
        XCTAssertTrue(chip.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(chip.frame.height, 44)
        XCTAssertEqual(chip.label, "Turn Plan off")
        XCTAssertEqual(app.textFields["menu-field"].placeholderValue, "What should the agent plan?")
        shoot("69-plan-is-on")
        chip.tap()
        XCTAssertTrue(chip.waitForNonExistence(timeout: 5))
        openMenu(app)
        turn(app, "Mode")
        XCTAssertTrue(eventually { access.isShown && access.isSelected })
    }

    @MainActor func testAnotherAgent() {
        let app = launch("menu-70")
        openMenu(app)
        turn(app, "Other agents")
        let codex = row(app, "Codex", "Starts a new chat")
        XCTAssertTrue(codex.waitForExistence(timeout: 5))
        XCTAssertTrue(row(app, "Cursor", "Starts a new chat").isEnabled)
        XCTAssertFalse(item(app, "Set up agents in Zeros on your Mac.").exists)
        shoot("70-another-agent")
        codex.tap()
        XCTAssertTrue(codex.waitForNonExistence(timeout: 5), "Another agent closes the menu")
        XCTAssertEqual(app.staticTexts["menu-asked"].label, "New chat with codex")
    }

    @MainActor func testAnAgentThatIsNotSetUpCannotBeChosen() {
        let app = launch("menu-71")
        openMenu(app)
        turn(app, "Other agents")
        let cursor = row(app, "Cursor", "Not set up")
        XCTAssertTrue(cursor.waitForExistence(timeout: 5))
        XCTAssertFalse(cursor.isEnabled)
        XCTAssertTrue(row(app, "Codex", "Starts a new chat").isEnabled)
        let way = item(app, "Set up agents in Zeros on your Mac.")
        XCTAssertTrue(way.exists && !way.isEnabled)
        XCTAssertGreaterThan(way.frame.minY, cursor.frame.minY)
        shoot("71-agent-not-set-up")
        cursor.tap()
        XCTAssertTrue(cursor.isShown, "A row that is off leaves the menu open")
        XCTAssertFalse(app.staticTexts["menu-asked"].exists)
    }

    @MainActor func testModelsThatCannotLoadComeAfterTryingAgain() {
        let app = launch("menu-72")
        openMenu(app)
        let again = item(app, "Try again"), line = item(app, "Couldn’t load models")
        XCTAssertTrue(item(app, "Opus 5.6").isSelected)
        XCTAssertTrue(line.exists && !line.isEnabled && again.isEnabled)
        XCTAssertFalse(item(app, "Effort").exists)
        shoot("72-models-cannot-load")
        again.tap()
        XCTAssertTrue(eventually { again.exists && !again.isEnabled })
        // In the same menu, without opening it again.
        XCTAssertTrue(item(app, "Sonnet 5.6").waitForExistence(timeout: 10))
        XCTAssertFalse(line.exists || again.exists)
        shoot("72-after-trying-again")
    }

    @MainActor func testConnectedTools() {
        let app = launch("menu-73")
        let figma = app.switches["Figma"], github = app.switches["GitHub"]
        XCTAssertTrue(figma.waitForExistence(timeout: 20))
        XCTAssertTrue(app.navigationBars["Tools"].exists)
        XCTAssertEqual(github.value as? String, "1")
        XCTAssertEqual(figma.value as? String, "0")
        let signIn = app.buttons["tool-button-linear"], again = app.buttons["tool-button-test"]
        XCTAssertEqual(signIn.label, "Sign in, Linear")
        XCTAssertEqual(again.label, "Try again, Test server")
        XCTAssertTrue(again.isShown, "The sheet is as high as its rows")
        shoot("73-connected-tools")
        figma.tap()
        XCTAssertTrue(eventually { figma.value as? String == "1" })
        github.tap()
        XCTAssertTrue(eventually { github.value as? String == "0" })
        // A little above what you see still counts.
        signIn.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: -3)).tap()
        XCTAssertTrue(app.switches["Linear"].waitForExistence(timeout: 5))
        again.tap()
        XCTAssertTrue(again.waitForNonExistence(timeout: 5))
        shoot("73-after-each")
        app.navigationBars["Tools"].buttons.firstMatch.tap()
        XCTAssertTrue(figma.waitForNonExistence(timeout: 5))
    }

    /// What the server can't do yet has no switch and no button.
    @MainActor func testToolsThatCanOnlyBeRead() {
        let app = launch("menu-73-plain")
        XCTAssertTrue(app.navigationBars["Tools"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["Claude reports its MCP servers after the next message starts."].exists)
        XCTAssertEqual(app.switches.count, 0)
        XCTAssertFalse(app.buttons["tool-button-linear"].exists || app.buttons["tool-button-test"].exists)
        shoot("73-only-to-read")
    }

    /// As the simulator's region writes it: in India 124,000 is 1,24,000.
    private func tokens(_ used: Int) -> String { "\(used.formatted()) of \(200_000.formatted()) tokens" }

    @MainActor func testContextAndLimits() {
        let app = launch("menu-74")
        let chat = app.descendants(matching: .any)["context-chat"].firstMatch, compact = app.buttons["Compact now"]
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        XCTAssertTrue(chat.label.contains("62%") && chat.label.contains(tokens(124_000)), chat.label)
        let last = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'Starts again on Monday, 9:00 AM'")).firstMatch
        XCTAssertTrue(last.isShown, "The sheet is as high as its rows")
        XCTAssertTrue(app.staticTexts["Your Claude plan"].exists)
        shoot("74-context-and-limits")
        compact.tap()
        XCTAssertTrue(eventually { chat.label.contains("6%") && chat.label.contains(tokens(12_000)) })
        app.navigationBars["Context and limits"].buttons.firstMatch.tap()
        XCTAssertTrue(compact.waitForNonExistence(timeout: 5))
    }

    @MainActor func testContextNobodyHasSaidYet() {
        let app = launch("menu-74-empty")
        let chat = app.descendants(matching: .any)["context-chat"].firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        XCTAssertEqual(chat.label, "This chat")
        XCTAssertFalse(app.buttons["Compact now"].exists || app.staticTexts["Your Claude plan"].exists)
        shoot("74-without-numbers")
    }
}
