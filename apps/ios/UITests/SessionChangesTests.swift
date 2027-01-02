import XCTest

/// Changed files and pull requests, frames 108 to 115, 150 and 151, on made-up data: nothing here reaches GitHub.
final class SessionChangesTests: SessionCase {
    /// The line above the message field, once it says `words`.
    @MainActor private func line(_ app: XCUIApplication, _ words: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let pill = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request' AND label BEGINSWITH %@", words)).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 15), "The line doesn’t say “\(words)”", file: file, line: line)
        return pill
    }

    @MainActor private func step(_ app: XCUIApplication) -> XCUIElement { app.buttons["session-pull-request-step"].firstMatch }

    /// Anything on screen whose label contains `words`.
    @MainActor private func words(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    @MainActor private func row(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name + ",")).firstMatch
    }

    /// 108: the finished chat with the files it changed and its pull request.
    @MainActor func testFinishedChatShowsItsPullRequest() throws {
        let app = launch("changes")
        let pill = line(app, "Pull request open")
        XCTAssertTrue(pill.label.contains("1598"), pill.label)
        XCTAssertFalse(step(app).exists, "An open pull request has no next step here")
        XCTAssertGreaterThanOrEqual(pill.frame.height, 44)
        let steps = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Edited 4 files'")).firstMatch
        XCTAssertTrue(steps.waitForExistence(timeout: 5))
        XCTAssertEqual(steps.label, "Edited 4 files, 149 lines added, 105 removed")
        XCTAssertGreaterThan(app.buttons["copy-answer"].frame.minY, steps.frame.minY)
        shoot(app, "finished-turn", settled: pill)
        steps.tap()
        let first = row(app, "ActivityLead.swift"), last = row(app, "puzzle-vectors.json")
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "4 changed files").exists)
        XCTAssertEqual(app.buttons.matching(identifier: "turn-change").count, 4)
        XCTAssertFalse(app.buttons["turn-changes-more"].exists)
        XCTAssertTrue(last.exists)
        shoot(app, "finished-turn-steps", settled: last)

        first.tap()
        XCTAssertTrue(app.navigationBars["ActivityLead.swift"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Lines 24 to 40"].waitForExistence(timeout: 10))
        app.buttons["Close"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["ActivityLead.swift"].waitForNonExistence(timeout: 5))
        last.tap()
        XCTAssertTrue(app.navigationBars["puzzle-vectors.json"].waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "File 4 of 4").waitForExistence(timeout: 10))
        // A file stands on the chat's ground, darker than its sheet.
        try checkEndsUnderTitle(app, in: app.scrollViews["file-lines"], after: app.navigationBars.buttons["Close"].firstMatch,
                                pulling: -60, picture: "session-110-under-the-title")
    }

    /// 109 and 110: every changed file, the lines of one, and the way from file to file.
    @MainActor func testChangedFilesAndTheirLines() {
        addTeardownBlock { @MainActor in XCUIDevice.shared.orientation = .portrait }
        let app = launch("changes-list")
        line(app, "7 changed files").tap()
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
        app.buttons["status-files"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Changes"].waitForExistence(timeout: 5))
        let first = row(app, "ActivityLead.swift")
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue(first.label.contains("6 lines added, 2 removed"), first.label)
        XCTAssertTrue(app.staticTexts["apps/ios/App/Design"].exists)
        XCTAssertTrue(words(app, "7 files, 184 lines added, 197 removed").exists)
        XCTAssertTrue(row(app, "OldLoader.swift").label.contains("deleted"))
        XCTAssertTrue(row(app, "RowLoader.swift").label.contains("new"))
        XCTAssertTrue(row(app, "puzzle-vectors.json").exists)
        shoot(app, "session-109-all-files", settled: first)

        first.tap()
        XCTAssertTrue(app.navigationBars["ActivityLead.swift"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Lines 24 to 40"].waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "Line 26, removed, let waiting: Bool").exists)
        XCTAssertTrue(words(app, "Line 26, added, let on: Bool").exists)
        XCTAssertTrue(words(app, "File 1 of 7").exists)
        XCTAssertFalse(app.buttons["Previous file"].isEnabled)
        shoot(app, "session-110-one-file", settled: app.buttons["Next file"])

        app.buttons["Next file"].tap()
        XCTAssertTrue(app.navigationBars["DesignGallery.swift"].waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "File 2 of 7").waitForExistence(timeout: 5))
        app.buttons["Previous file"].tap()
        XCTAssertTrue(app.navigationBars["ActivityLead.swift"].waitForExistence(timeout: 5))

        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(app.staticTexts["Lines 24 to 40"].waitForExistence(timeout: 5))
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        // The app's own picture is cut while it lies on its side.
        let wide = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        wide.name = "tour-session-110-one-file-landscape"
        wide.lifetime = .keepAlways
        add(wide)
        XCUIDevice.shared.orientation = .portrait

        app.navigationBars["ActivityLead.swift"].buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Changes"].waitForExistence(timeout: 5))
    }

    /// 111: changes and no pull request yet. The button gives the agent the task once.
    @MainActor func testChangesWithoutAPullRequest() {
        let app = launch("no-pull-request")
        let pill = line(app, "4 changed files"), create = step(app)
        XCTAssertFalse(create.exists)
        pill.tap()
        XCTAssertTrue(create.waitForExistence(timeout: 5))
        XCTAssertEqual(create.label, "Create PR")
        shoot(app, "status-sample-no-pull-request", settled: create)
        create.tap()
        let again = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request-step' AND enabled == true")).firstMatch
        XCTAssertTrue(again.waitForNonExistence(timeout: 5), "A second tap would send the task twice")
    }

    /// 112: the pull request with its checks.
    @MainActor func testPullRequestWithItsChecks() {
        let app = launch("pull-pending")
        line(app, "3 checks pending").tap()
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "Use the Run stream for working rows").waitForExistence(timeout: 5))
        let status = app.descendants(matching: .any).matching(identifier: "pull-request-state").firstMatch
        XCTAssertTrue(status.label.contains("3 checks running") || (status.value as? String)?.contains("3 checks running") == true)
        let github = app.buttons["pull-request-github"]
        XCTAssertTrue(github.waitForExistence(timeout: 5))
        XCTAssertTrue(github.label.contains("1598") || (github.value as? String)?.contains("1598") == true)
        shoot(app, "status-sample-pull-request")
        let checks = app.buttons["status-checks"].firstMatch
        if !checks.isHittable { app.collectionViews.firstMatch.swipeUp() }
        XCTAssertTrue(checks.waitForExistence(timeout: 5))
        checks.tap()
        XCTAssertTrue(words(app, "Build, passed, 6 minutes").waitForExistence(timeout: 5))
        for name in ["Build, passed, 6 minutes", "Tests, running, 4 minutes", "Composer, running, 2 minutes", "Secret scan, passed, 20 seconds",
                     "Review, not started"] {
            XCTAssertTrue(words(app, name).exists, name)
        }
    }

    /// 113: what is red comes with the step that repairs it.
    @MainActor func testChecksThatFailedAndConflicts() {
        var app = launch("pull-failed")
        let failed = line(app, "2 checks failed")
        failed.tap()
        XCTAssertTrue(step(app).waitForExistence(timeout: 5))
        XCTAssertEqual(step(app).label, "Fix checks")
        shoot(app, "status-sample-checks-failed", settled: step(app))
        app.terminate()
        app = launch("pull-conflicts")
        let conflicts = line(app, "Merge conflicts")
        conflicts.tap()
        XCTAssertTrue(step(app).waitForExistence(timeout: 5))
        XCTAssertEqual(step(app).label, "Resolve")
        shoot(app, "status-sample-conflicts", settled: step(app))
    }

    /// 114 and 150: merging asks first, and Cancel leaves everything as it is.
    @MainActor func testMergingAsksFirst() {
        let app = launch("pull-ready")
        let pill = line(app, "Ready to merge")
        pill.tap()
        XCTAssertTrue(step(app).waitForExistence(timeout: 5))
        XCTAssertEqual(step(app).label, "Merge")
        shoot(app, "status-sample-ready-to-merge", settled: step(app))
        step(app).tap()
        let question = app.alerts.firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        XCTAssertEqual(question.label, "Merge #1598 into main?")
        XCTAssertTrue(question.buttons["Merge"].exists)
        shoot(app, "session-150-merge-question", settled: question)
        question.buttons["Cancel"].tap()
        XCTAssertTrue(question.waitForNonExistence(timeout: 5))
        XCTAssertEqual(step(app).label, "Merge")
    }

    /// 115: merged, so the workspace can go.
    @MainActor func testMergedOffersToArchive() {
        let app = launch("pull-merged")
        let pill = line(app, "Merged")
        pill.tap()
        XCTAssertTrue(step(app).waitForExistence(timeout: 5))
        XCTAssertEqual(step(app).label, "Archive")
        shoot(app, "status-sample-merged", settled: step(app))
    }

    /// 151: a file opened from the chat names itself, also while the workspace's computer sleeps.
    @MainActor func testAFileOfASleepingWorkspace() {
        let app = XCUIApplication()
        // Not `launch`: the sheet covers the chat's own buttons.
        app.launchArguments = ["-fixture-account", "-session-sample", "asleep-file"]
        app.launchForTest()
        XCTAssertTrue(app.navigationBars["ActivityLead.swift"].waitForExistence(timeout: 15), "The file didn’t open")
        XCTAssertTrue(app.staticTexts["The workspace is asleep"].waitForExistence(timeout: 5))
        let start = app.buttons["Start"]
        shoot(app, "session-151-asleep", settled: start)
        start.tap()
        XCTAssertTrue(app.staticTexts["Lines 24 to 40"].waitForExistence(timeout: 15))
    }

    /// 151: files need the workspace's computer. Nothing starts it but the button.
    @MainActor func testFilesOfASleepingWorkspace() {
        let app = launch("asleep-files")
        XCTAssertFalse(app.buttons["session-pull-request"].firstMatch.exists)
        app.buttons["More"].firstMatch.tap()
        app.buttons["Changes"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["The workspace is asleep"].waitForExistence(timeout: 10))
        let start = app.buttons["Start"]
        shoot(app, "session-151-asleep-list", settled: start)
        start.tap()
        XCTAssertTrue(row(app, "ActivityLead.swift").waitForExistence(timeout: 15))
        XCTAssertFalse(app.staticTexts["The workspace is asleep"].exists)
    }
}
