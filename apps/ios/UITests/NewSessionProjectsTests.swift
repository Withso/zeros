import XCTest

final class NewSessionProjectsTests: SessionCase {
    @MainActor private func home(_ example: String, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchEnvironment["PROJECTS_EXAMPLE"] = example
        app.launchForTest()
        return app
    }

    @MainActor @discardableResult private func write(_ app: XCUIApplication, words: String = "Keep these words") -> XCUIElement {
        let start = app.buttons["New Workspace"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        if !words.isEmpty { field.tap(); field.typeText(words) }
        return field
    }

    @MainActor private func row(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        let button = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5), name)
        return button
    }

    /// From the menu to the list. Before the first use both have the same projects, so the menu has to be gone.
    @MainActor private func allProjects(_ app: XCUIApplication) {
        row(app, "All projects").tap()
        XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["All projects"].waitForNonExistence(timeout: 5))
    }

    @MainActor private func projects(_ app: XCUIApplication) {
        let menu = app.buttons["session-options"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        row(app, "Project").tap()
    }

    @MainActor func testChooseSearchSwitchAndRestore() {
        let app = home("many")
        let field = write(app)
        let send = app.buttons["create-workspace"]
        XCTAssertFalse(send.isEnabled)
        app.buttons["repository-chip"].tap()
        // Nobody has used a project here yet, so the menu has the list's first ones.
        let firsts = ["Design tokens", "Docs", "Library", "Mobile", "Website", "Playground", "All projects"].map { row(app, $0) }
        for (above, below) in zip(firsts, firsts.dropFirst()) { XCTAssertLessThan(above.frame.midY, below.frame.midY, below.label) }
        XCTAssertFalse(firsts.contains { $0.isSelected })
        shoot(app, "projects-first-menu")
        allProjects(app)
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        shoot(app, "projects-all")
        search.tap()
        search.typeText("payments")
        XCTAssertTrue(app.staticTexts["No project found."].waitForExistence(timeout: 5))
        shoot(app, "projects-no-result")
        checkSheetGround(app, at: app.staticTexts["No project found."])
        search.buttons.firstMatch.tap()
        row(app, "Mobile").tap()
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Mobile"))
        options.tap()
        let start = row(app, "Start from")
        XCTAssertTrue(start.label.contains("3 repositories"))
        shoot(app, "projects-options")
        start.tap()
        row(app, "mobile-api").tap()
        let release = app.buttons["branch-release/2.0"]
        XCTAssertTrue(release.waitForExistence(timeout: 5))
        release.tap()
        XCTAssertTrue(row(app, "mobile-api").label.contains("release/2.0"))
        shoot(app, "projects-repositories")
        checkSheetGround(app, at: row(app, "mobile-api"), below: false)
        app.buttons["Close"].firstMatch.tap()
        projects(app)
        shoot(app, "projects-recent")
        row(app, "All projects").tap()
        row(app, "Docs").tap()
        XCTAssertEqual(field.value as? String, "Keep these words")
        projects(app)
        row(app, "Mobile").tap()
        XCTAssertTrue(options.label.contains("Mobile"))
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchForTest()
        XCTAssertEqual(write(app, words: "").value as? String, "Keep these words")
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        options.tap()
        row(app, "Start from").tap()
        XCTAssertTrue(row(app, "mobile-api").label.contains("release/2.0"))
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(send.isEnabled)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }

    @MainActor private func checkRecentProjects(_ app: XCUIApplication, denied: Bool) {
        projects(app)
        let names = ["Docs", "Library", "Mobile", "Website", "All projects"]
        let items = names.map { row(app, $0) }
        XCTAssertFalse(app.buttons["Design tokens"].exists || app.buttons["Playground"].exists)
        for (name, item) in zip(names, items) {
            XCTAssertTrue(item.isHittable && item.isEnabled, name)
            XCTAssertEqual(item.isSelected, name == "Docs", name)
            XCTAssertEqual(item.label.contains("No access to mobile-api"), denied && name == "Mobile", name)
        }
        for (above, below) in zip(items, items.dropFirst()) {
            XCTAssertLessThan(above.frame.midY, below.frame.midY, "\(above.label) before \(below.label)")
        }
    }

    @MainActor func testRecentProjectsKeepOrderSelectionAndRepositoryAccess() {
        let app = home("many")
        write(app)
        let options = app.buttons["session-options"]
        // Build the history through the picker, then reopen the same draft with changed repository access.
        for name in ["Website", "Mobile", "Library", "Docs"] {
            if name == "Website" { app.buttons["repository-chip"].tap() } else { projects(app) }
            allProjects(app)
            row(app, name).tap()
            XCTAssertTrue(options.waitForExistence(timeout: 5))
            XCTAssertTrue(options.label.contains(name))
        }
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "denied"
        app.launchForTest()
        let field = write(app, words: "")
        XCTAssertEqual(field.value as? String, "Keep these words")
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Docs"))
        let tutorial = app.typingTutorial
        dismissTypingTutorial(in: app)
        checkRecentProjects(app, denied: false)
        XCTAssertFalse(tutorial.exists)
        shoot(app, "projects-several-recent")

        row(app, "All projects").tap()
        XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(row(app, "Docs").isSelected)
        let mobile = row(app, "Mobile")
        XCTAssertFalse(mobile.isSelected)
        shoot(app, "projects-all-selected")
        checkSheetGround(app, at: row(app, "Playground"))
        mobile.tap()
        let denial = app.staticTexts["No access to mobile-api"]
        XCTAssertTrue(denial.waitForExistence(timeout: 5))
        let send = app.buttons["create-workspace"]
        XCTAssertFalse(send.isEnabled)

        for name in ["Library", "Docs"] {
            projects(app)
            row(app, name).tap()
            XCTAssertTrue(denial.waitForNonExistence(timeout: 5))
            XCTAssertTrue(options.label.contains(name))
            XCTAssertTrue(send.isEnabled)
        }
        XCTAssertEqual(field.value as? String, "Keep these words")
        checkRecentProjects(app, denied: true)
        XCTAssertFalse(tutorial.exists)
        shoot(app, "projects-several-denied")
    }

    @MainActor func testFilesAndProjectStayWithTheirOrganization() {
        let app = home("many", arguments: ["-fixture-new-attachments"])
        let field = write(app)
        app.buttons["add-attachment"].tap()
        app.buttons["Files"].tap()
        let file = app.buttons["composer-tile-remove"]
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        app.buttons["repository-chip"].tap()
        allProjects(app)
        row(app, "Docs").tap()
        projects(app)
        row(app, "All projects").tap()
        row(app, "Mobile").tap()
        XCTAssertTrue(file.exists)
        XCTAssertEqual(field.value as? String, "Keep these words")
        shoot(app, "projects-files")
        app.buttons["close-new-session"].tap()
        app.buttons["Organization"].tap()
        app.buttons["Empty organization"].tap()
        XCTAssertTrue(app.staticTexts["No workspaces yet"].waitForExistence(timeout: 10))
        XCTAssertNotEqual(write(app, words: "").value as? String, "Keep these words")
        XCTAssertFalse(file.exists)
        XCTAssertTrue(app.buttons["repository-chip"].waitForExistence(timeout: 5))
        app.buttons["close-new-session"].tap()
        app.buttons["Organization"].tap()
        app.buttons["Example organization"].tap()
        XCTAssertTrue(app.buttons["workspace-44444444-4444-4444-8444-444444444444"].waitForExistence(timeout: 10))
        XCTAssertEqual(write(app, words: "").value as? String, "Keep these words")
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["session-options"].label.contains("Mobile"))
    }

    @MainActor func testKnownProjectsSurviveAnOfflineRelaunch() {
        let app = home("many")
        write(app)
        app.buttons["repository-chip"].tap()
        allProjects(app)
        row(app, "Docs").tap()
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "offline"
        app.launchForTest()
        XCTAssertEqual(write(app, words: "").value as? String, "Keep these words")
        projects(app)
        row(app, "All projects").tap()
        XCTAssertTrue(row(app, "Docs").isSelected)
        XCTAssertFalse(app.staticTexts["Couldn’t load projects."].exists)
        shoot(app, "projects-offline")
        row(app, "Mobile").tap()
        XCTAssertTrue(app.buttons["session-options"].label.contains("Mobile"))
    }

    @MainActor func testDeniedChoiceAndRecovery() {
        let app = home("denied")
        let field = write(app)
        app.buttons["repository-chip"].tap()
        allProjects(app)
        row(app, "Mobile").tap()
        XCTAssertTrue(app.staticTexts["No access to mobile-api"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "projects-denied")
        projects(app)
        XCTAssertTrue(row(app, "Mobile").label.contains("No access to mobile-api"))
        shoot(app, "projects-denied-choice")
        row(app, "All projects").tap()
        row(app, "Docs").tap()
        XCTAssertEqual(field.value as? String, "Keep these words")
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor func testLargestProjectText() {
        let app = home("first", arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        write(app)
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.isHittable)
        XCTAssertGreaterThanOrEqual(options.frame.height, 44)
        shoot(app, "projects-largest-text")
        projects(app)
        row(app, "All projects").tap()
        let docs = row(app, "Docs")
        XCTAssertTrue(docs.isHittable)
        XCTAssertGreaterThanOrEqual(docs.frame.height, 44)
        shoot(app, "projects-largest-list")
        checkSheetGround(app, at: docs)
        docs.tap()
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor func testUncertainCreateReturnsWordsAndChecksAgain() {
        let app = home("receipt")
        write(app)
        app.buttons["repository-chip"].tap()
        allProjects(app)
        row(app, "Mobile").tap()
        app.buttons["create-workspace"].tap()
        let retry = app.buttons["retry-create"]
        let card = app.buttons["pending-card"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        XCTAssertEqual(card.label, "Keep these words, Not sure if it was made")
        XCTAssertEqual(retry.label, "Check again")
        shoot(app, "projects-uncertain-first", settled: retry)
        XCTAssertFalse(app.buttons["create-workspace"].exists)
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let field = write(app, words: "")
        projects(app)
        row(app, "All projects").tap()
        row(app, "Docs").tap()
        field.tap()
        field.typeText("a later edit")
        let complete = NSPredicate(format: "identifier == 'workspace-draft' AND value == %@", "a later edit")
        XCTAssertTrue(app.descendants(matching: .any).matching(complete).firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "a later edit")
        app.buttons["close-new-session"].tap()
        let start = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        start.tap()
        let title = app.descendants(matching: .any)["pending-title"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(title.label.contains("Mobile"))
        XCTAssertEqual(card.label, "Keep these words, Not sure if it was made")
        shoot(app, "projects-check-original", settled: retry)
        retry.tap()
        XCTAssertTrue(retry.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(card.label, "Keep these words, Not sure if it was made")
        XCTAssertEqual(retry.label, "Check again")
        shoot(app, "projects-uncertain-replay", settled: retry)
        retry.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        let sent = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label == %@", "You said: Keep these words")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 15))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        XCTAssertEqual(write(app, words: "").value as? String, "a later edit")
        XCTAssertTrue(app.buttons["session-options"].label.contains("Docs"))
    }

    @MainActor func testFirstWorkspaceModels() {
        let app = home("first")
        write(app)
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        app.buttons["session-options"].tap()
        row(app, "Model").tap()
        let model = row(app, "Opus 5.5")
        XCTAssertFalse(app.buttons["Fast"].exists || app.buttons["Effort"].exists)
        shoot(app, "projects-first-models")
        model.tap()
        XCTAssertTrue(app.buttons["session-options"].label.contains("Opus 5.5"))
    }

    @MainActor func testEmptyLoadingAndRetry() {
        let empty = home("empty")
        write(empty)
        XCTAssertTrue(empty.staticTexts["No project yet. Add one in Zeros on your Mac."].waitForExistence(timeout: 5))
        XCTAssertFalse(empty.buttons["create-workspace"].isEnabled)
        shoot(empty, "projects-empty")
        // Nothing to send yet: a grey arrow, but one that can be seen. In a chat it is 42 lighter than its disc.
        let send = empty.buttons["create-workspace"].middleGreys()
        XCTAssertGreaterThan(send.ink - send.ground, 35, "The arrow is lost in its disc: \(send)")
        empty.terminate()
        let loading = home("loading")
        write(loading)
        loading.buttons["repository-chip"].tap()
        XCTAssertFalse(row(loading, "Loading…").isEnabled)
        shoot(loading, "projects-loading")
        loading.terminate()
        let retry = home("retry")
        let field = write(retry)
        retry.buttons["repository-chip"].tap()
        XCTAssertTrue(retry.staticTexts["Couldn’t load projects."].waitForExistence(timeout: 5))
        shoot(retry, "projects-retry")
        XCTAssertLessThan(retry.staticTexts["Couldn’t load projects."].frame.midY, retry.frame.midY)
        checkSheetGround(retry, at: row(retry, "Try again"))
        row(retry, "Try again").tap()
        row(retry, "Docs").tap()
        XCTAssertEqual(field.value as? String, "Keep these words")
    }

    @MainActor func testChangedAccessOnOpenPage() {
        for (scenario, line) in [
            ("free", "New workspaces need Pro."),
            ("hold", "You’re on hold in Example organization. Ask an owner to free a seat."),
            ("off", "Cloud workspaces are off")
        ] {
            let app = home(scenario)
            let start = app.buttons["New Workspace"]
            XCTAssertTrue(start.waitForExistence(timeout: 10))
            start.tap()
            XCTAssertTrue(app.staticTexts[line].waitForExistence(timeout: 5))
            let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
            if scenario == "off" {
                XCTAssertFalse(field.exists)
            } else {
                XCTAssertTrue(field.waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.buttons["session-options"].label.contains("Docs"))
                field.tap()
                field.typeText("Keep these words")
                XCTAssertEqual(field.value as? String, "Keep these words")
                XCTAssertTrue(app.buttons["create-workspace"].exists)
                XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
            }
            shoot(app, "projects-" + scenario)
            app.buttons["close-new-session"].tap()
            XCTAssertTrue(app.navigationBars["New session"].waitForNonExistence(timeout: 5))
            XCTAssertFalse(start.exists)
            app.terminate()
        }
    }

    @MainActor func testDisconnectedAgentCanBeReplacedExplicitly() {
        let app = home("first")
        write(app)
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        app.buttons["session-options"].tap()
        row(app, "Model").tap()
        row(app, "Other agents").tap()
        row(app, "Codex").tap()
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "disconnected"
        app.launchForTest()
        let field = write(app, words: "")
        XCTAssertTrue(app.staticTexts["Codex isn’t set up for Example organization."].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "projects-agent-missing")
        row(app, "Pick another").tap()
        row(app, "Claude Code").tap()
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(field.value as? String, "Keep these words")
    }

    @MainActor func testProjectEligibility() {
        for (example, line) in [
            ("building", "Docs is still being built. This takes a little longer."),
            ("admin", "Build your Cloud Computer first, in Zeros on your Mac."),
            ("member", "No Cloud Computer yet. Ask an admin to build it."),
            ("agents", "No agent is set up. Add one in Zeros on your Mac."),
            ("github", "Your GitHub access doesn’t include docs."),
            ("expired", "Your GitHub connection ended. Connect it again in Zeros on your Mac.")
        ] {
            let app = home(example)
            write(app)
            XCTAssertTrue(app.staticTexts[line].waitForExistence(timeout: 5), example)
            XCTAssertEqual(app.buttons["create-workspace"].isEnabled, example == "building")
            shoot(app, "projects-" + example)
            // Two lines of about the same length, not one full and one with a single word.
            if example == "agents" { XCTAssertLessThan(app.staticTexts[line].frame.width, app.frame.width * 0.55) }
            app.terminate()
        }
    }
}

extension NewSessionProjectsTests {
    @MainActor func testLegacyPickerRechecksExpiredAccess() {
        let app = home("legacySheet")
        let field = write(app)
        app.buttons["repository-chip"].tap()
        let choice = app.buttons["repo-example/project"]
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        choice.tap()
        let line = app.staticTexts["Your GitHub connection ended. Connect it again in Zeros on your Mac."]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "projects-legacy-expired")
        projects(app)
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        choice.tap()
        XCTAssertTrue(line.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
        XCTAssertEqual(field.value as? String, "Keep these words")
    }
}
