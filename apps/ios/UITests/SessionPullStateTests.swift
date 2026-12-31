import XCTest

final class SessionPullStateTests: SessionCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ scenario: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-pull", scenario]
        app.launchForTest()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 15))
        workspace.tap()
        XCTAssertTrue(app.buttons["session-title"].firstMatch.waitForExistence(timeout: 15))
        return app
    }

    @MainActor private func check(_ scenario: String, _ words: String, _ step: String, _ note: String? = nil) {
        let app = open(scenario)
        defer { app.terminate() }
        let pill = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request' AND label BEGINSWITH %@", words)).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["session-pull-request-step"].firstMatch.exists)
        if let note {
            XCTAssertTrue(pill.label.contains(note), pill.label)
            XCTAssertEqual(pill.frame.height, 44, accuracy: 1)
        }
        shoot(app, "session-113-" + scenario, settled: pill)
        pill.tap()
        let state = app.descendants(matching: .any).matching(identifier: "pull-request-state").firstMatch
        XCTAssertTrue(state.waitForExistence(timeout: 5))
        let spoken = state.label + " " + (state.value as? String ?? "")
        XCTAssertTrue(spoken.localizedCaseInsensitiveContains(words), spoken)
        if let note { XCTAssertTrue(spoken.contains(note), spoken) }
        XCTAssertEqual(app.buttons["session-pull-request-step"].firstMatch.label, step)
        shoot(app, "status-" + scenario)
        expand(app)
        if scenario == "required" { shoot(app, "status-failed-expanded") }
        app.buttons["status-checks"].firstMatch.tap()
        let failed = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Tests, failed'")).firstMatch
        XCTAssertTrue(failed.waitForExistence(timeout: 5))
        shoot(app, "session-113-sheet-" + scenario)
    }

    @MainActor func testOptionalFailureKeepsMerge() { check("optional", "Ready to merge", "Merge", "1 optional check failed") }

    @MainActor func testUnknownRequirementKeepsGitHubsVerdict() { check("unknown", "Ready to merge", "Merge", "1 check failed") }

    @MainActor func testPartialResultsKeepTheFailureAndTheMissingChecksWarning() {
        check("partial", "Ready to merge", "Merge", "1 optional check failed · some checks may be missing")
    }

    @MainActor func testRequiredFailureAndConflicts() {
        check("required", "1 check failed", "Fix checks")
        check("conflicts", "Merge conflicts", "Resolve")
    }

    @MainActor func testNewCommitOffersCreateAndKeepsArchive() {
        let app = open("later")
        let create = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request-step' AND label == 'Create PR'")).firstMatch

        let pill = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request' AND label CONTAINS 'Merged'")).firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        XCTAssertTrue(pill.label.contains("Merged"))
        shoot(app, "session-115-new-commit", settled: pill)
        pill.tap()
        let archive = app.buttons["status-archive"].firstMatch
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        expand(app)
        XCTAssertTrue(app.buttons["pull-request-github"].firstMatch.exists)
        XCTAssertGreaterThan(archive.frame.minY, create.frame.maxY)
        XCTAssertTrue(state(app).label.contains("new changes") || (state(app).value as? String)?.contains("new changes") == true)
        shoot(app, "status-merged-new-work", settled: archive)
        archive.tap()
        let question = app.alerts.firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        question.buttons["Cancel"].tap()
        create.tap()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'message-text' AND label CONTAINS 'Create a PR'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
    }

    @MainActor private func expand(_ app: XCUIApplication) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let title = app.navigationBars["Workspace status"].firstMatch
        origin.withOffset(CGVector(dx: app.frame.midX, dy: title.frame.midY))
            .press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: app.frame.midX, dy: 40)))
    }

    @MainActor private func state(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "pull-request-state").firstMatch
    }

    @MainActor private func status(_ scenario: String) -> XCUIApplication {
        let app = open(scenario)
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 12))
        XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
        pill.tap()
        XCTAssertTrue(state(app).waitForExistence(timeout: 8))
        return app
    }

    @MainActor func testDraftDescriptionAndReady() {
        let app = status("draft")
        let ready = app.buttons["session-pull-request-step"].firstMatch
        XCTAssertTrue(ready.waitForExistence(timeout: 8))
        XCTAssertEqual(ready.label, "Ready for review")
        shoot(app, "status-draft", settled: ready)
        expand(app)
        shoot(app, "status-draft-expanded", settled: app.buttons["status-description"])
        app.buttons["status-description"].tap()
        let title = app.navigationBars["Description"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        shoot(app, "status-description", settled: title)
        title.buttons.element(boundBy: 0).tap()
        ready.tap()
        let merge = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request-step' AND label == 'Merge'")).firstMatch
        XCTAssertTrue(merge.waitForExistence(timeout: 10))
    }

    @MainActor func testStatusSummaries() {
        for (scenario, words, action) in [("files", "1 file changed", "Create PR"), ("pending", "1 check running", ""),
                                          ("ready", "Ready to merge", "Merge"), ("merged", "Merged", "Archive"),
                                          ("closed", "Closed", "Archive")] {
            let app = status(scenario)
            let expected = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'pull-request-state' AND (label CONTAINS %@ OR value CONTAINS %@)", words, words)).firstMatch
            XCTAssertTrue(expected.waitForExistence(timeout: 6))
            if scenario == "pending" { expand(app) }
            let button = app.buttons["session-pull-request-step"].firstMatch
            if action.isEmpty { XCTAssertFalse(button.exists) } else {
                XCTAssertTrue(button.waitForExistence(timeout: 8))
                XCTAssertEqual(button.label, action)
            }
            shoot(app, "status-" + scenario, settled: expected)
            app.terminate()
        }
    }

    @MainActor func testCheckGroupsAndLog() {
        let app = status("required")
        expand(app)
        app.buttons["status-checks"].tap()
        let tests = app.buttons["check-job-9"]
        XCTAssertTrue(tests.waitForExistence(timeout: 8))
        shoot(app, "status-checks", settled: tests)
        tests.tap()
        let copy = app.buttons["Copy log"]
        XCTAssertTrue(copy.waitForExistence(timeout: 8))
        shoot(app, "status-log", settled: copy)
        copy.tap()
        tests.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        app.buttons["group-failed"].tap()
        XCTAssertTrue(tests.waitForNonExistence(timeout: 5))
    }

    @MainActor func testChangesMenuOpensTheFilesWithBackToStatus() {
        let app = open("files")
        app.buttons["More"].firstMatch.tap()
        app.buttons["Changes"].firstMatch.tap()
        let files = app.navigationBars["Changes"]
        XCTAssertTrue(files.waitForExistence(timeout: 8))
        let file = app.buttons["changed-file"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 10))
        file.tap()
        let title = app.navigationBars["List.swift"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'let rows = 2'")).firstMatch.waitForExistence(timeout: 8))
        title.buttons.element(boundBy: 0).tap()
        files.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
    }

    @MainActor func testRepairTasksGoToThisChat() {
        for (scenario, words) in [("required", "Fix the failing check"), ("conflicts", "Resolve")] {
            let app = status(scenario)
            let action = app.buttons["session-pull-request-step"].firstMatch
            XCTAssertTrue(action.waitForExistence(timeout: 8))
            action.tap()
            let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'message-text' AND label CONTAINS %@", words))
            XCTAssertTrue(sent.firstMatch.waitForExistence(timeout: 12))
            XCTAssertEqual(sent.count, 1)
            app.terminate()
        }
    }

    @MainActor func testRepositoriesAndBackFromChanges() {
        let app = status("several")
        expand(app)
        let first = state(app)
        XCTAssertTrue(first.label.contains("failed") || (first.value as? String)?.contains("failed") == true)
        XCTAssertEqual(app.buttons.matching(identifier: "status-files").count, 2)
        shoot(app, "status-repositories", settled: state(app))
        app.buttons["status-repository"].firstMatch.tap()
        XCTAssertTrue(app.buttons["pull-request-github"].waitForExistence(timeout: 5))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        app.buttons.matching(identifier: "status-files").element(boundBy: 1).tap()
        let files = app.navigationBars["Changes"]
        XCTAssertTrue(files.waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "changed-file").count, 1)
        shoot(app, "status-file-list", settled: files)
        files.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
    }
}
