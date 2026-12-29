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
        XCTAssertEqual(app.buttons["session-pull-request-step"].firstMatch.label, step)
        if let note {
            XCTAssertTrue(pill.label.contains(note), pill.label)
            XCTAssertEqual(pill.frame.height, 44, accuracy: 1)
        }
        shoot(app, "session-113-" + scenario, settled: pill)
        pill.tap()
        let state = app.descendants(matching: .any).matching(identifier: "pull-request-state").firstMatch
        XCTAssertTrue(state.waitForExistence(timeout: 5))
        XCTAssertTrue(state.label.localizedCaseInsensitiveContains(words), state.label)
        if let note { XCTAssertTrue(state.label.contains(note), state.label) }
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
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(pill.label.contains("Merged"))
        shoot(app, "session-115-new-commit", settled: pill)
        pill.tap()
        let archive = app.buttons["Archive"].firstMatch
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        let sheetCreate = app.collectionViews.buttons["Create PR"].firstMatch
        let github = app.buttons["pull-request-github"].firstMatch
        let gap = archive.frame.minY - sheetCreate.frame.maxY
        XCTAssertGreaterThan(gap, 10)
        XCTAssertEqual(gap, github.frame.minY - archive.frame.maxY, accuracy: 1)
        shoot(app, "session-115-new-commit-sheet", settled: archive)
        archive.tap()
        let question = app.alerts.firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        question.buttons["Cancel"].tap()
        sheetCreate.tap()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'message-text' AND label CONTAINS 'Create a PR'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
    }
}
