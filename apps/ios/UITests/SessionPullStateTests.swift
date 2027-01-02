import XCTest

final class SessionPullStateTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ scenario: String, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-pull", scenario] + arguments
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
        XCTAssertTrue(eventually { pill.value as? String == "20 lines added, 4 lines removed" })
        XCTAssertFalse(create.exists)
        shoot(app, "session-115-new-commit", settled: pill)
        pill.tap()
        let archive = app.buttons["status-archive"].firstMatch
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        captureStatusPair(app, "merged-new-work")
        checkStatusTotals(app, files: "1", lines: "20 lines added, 4 lines removed")
        XCTAssertTrue(app.buttons["pull-request-github"].firstMatch.exists)
        XCTAssertGreaterThan(archive.frame.minY, create.frame.maxY)
        XCTAssertTrue(state(app).label.contains("new changes") || (state(app).value as? String)?.contains("new changes") == true)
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

    @MainActor func testConflictedDraftOffersResolveInsteadOfReadyForReview() {
        let app = open("draft-conflicts")
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(eventually(12) { pill.exists && pill.label == "Merge conflicts, number 12" })
        XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
        pill.tap()
        let summary = state(app)
        XCTAssertTrue(summary.waitForExistence(timeout: 8))
        XCTAssertTrue((summary.label + (summary.value as? String ?? "")).contains("Merge conflicts"))
        let resolve = app.buttons["session-pull-request-step"].firstMatch
        XCTAssertTrue(eventually { resolve.isShown && resolve.isEnabled && resolve.label == "Resolve" })
        XCTAssertFalse(app.buttons["Ready for review"].exists)
        resolve.tap()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'message-text' AND label CONTAINS 'Resolve'"))
        XCTAssertTrue(sent.firstMatch.waitForExistence(timeout: 12))
        XCTAssertEqual(sent.count, 1)
    }

    @MainActor func testDraftDescriptionAndReady() {
        let app = open("draft")
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(eventually(12) { pill.exists && pill.label.contains("Draft") && pill.value as? String == "20 lines added, 4 lines removed" })
        XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
        shoot(app, "status-draft-pill", settled: pill)
        pill.tap()
        XCTAssertTrue(state(app).waitForExistence(timeout: 8))
        let ready = app.buttons["session-pull-request-step"].firstMatch
        XCTAssertTrue(ready.waitForExistence(timeout: 8))
        XCTAssertEqual(ready.label, "Ready for review")
        let link = app.buttons["pull-request-github"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        XCTAssertLessThan(link.frame.maxY, ready.frame.minY)
        captureStatusPair(app, "draft") { checkFade(over: ready, in: app) }
        checkStatusTotals(app, files: "1", lines: "20 lines added, 4 lines removed")
        app.buttons["status-description"].tap()
        let title = app.navigationBars["Description"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        shoot(app, "status-description", settled: title)
        title.buttons.element(boundBy: 0).tap()
        ready.tap()
        let merge = app.buttons.matching(NSPredicate(format: "identifier == 'session-pull-request-step' AND label == 'Merge'")).firstMatch
        XCTAssertTrue(merge.waitForExistence(timeout: 10))
    }

    /// On their way under the button the rows go into the sheet's ground little by little, without an edge.
    @MainActor private func checkFade(over button: XCUIElement, in app: XCUIApplication, line: UInt = #line) {
        guard let picture = app.screenshot().image.cgImage else { return XCTFail("Missing sheet", line: line) }
        let scale = CGFloat(picture.width) / app.frame.width
        // Beside the rows' words.
        let strip = CGRect(x: 30 * scale, y: (button.frame.minY - 44) * scale, width: scale, height: 42 * scale)
        guard let patch = picture.cropping(to: strip) else { return XCTFail("Button outside screen", line: line) }
        var greys = [UInt8](repeating: 0, count: 42)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: 1, height: 42, bitsPerComponent: 8, bytesPerRow: 1,
                      space: CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!, bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(patch, in: CGRect(x: 0, y: 0, width: 1, height: 42))
        }
        let steps = zip(greys, greys.dropFirst()).map { abs(Int($0) - Int($1)) }
        XCTAssertLessThan(steps.max() ?? 0, 4, "An edge above the button: \(greys)", line: line)
        // Half high a row stands there. At the whole height there is only the ground.
        if app.navigationBars["Workspace status"].frame.midY > app.frame.height * 0.36 {
            XCTAssertGreaterThan(greys.max() ?? 0, 36, "No row above the button, so nothing was tested", line: line)
        }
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
            if scenario == "files" || scenario == "ready" { captureStatusPair(app, scenario) }
            else { shoot(app, "status-" + scenario, settled: expected) }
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
        let last = app.staticTexts["Process completed with exit code 1."].firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertTrue(last.isHittable)
        let first = app.staticTexts["Test 1 passed"].firstMatch
        XCTAssertFalse(first.exists && first.isHittable)
        XCTAssertLessThan(last.frame.minX, app.frame.width * 0.12)
        XCTAssertLessThan(last.frame.height, 30)
        captureStatusPair(app, "log", title: "Checks") {
            XCTAssertTrue(last.isHittable)
            XCTAssertFalse(first.exists && first.isHittable)
        }

        let log = app.scrollViews["check-log"].firstMatch
        XCTAssertTrue(log.exists)
        for _ in 0..<4 where !first.exists || !first.isHittable { log.swipeDown(velocity: .fast) }
        XCTAssertTrue(first.isHittable)
        captureStatusPair(app, "log-start", title: "Checks") {
            XCTAssertTrue(first.isHittable)
            XCTAssertFalse(last.exists && last.isHittable)
        }

        tests.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        let running = app.buttons["check-job-10"]
        running.tap()
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.isHittable)
        XCTAssertFalse(last.exists && last.isHittable)
        running.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        tests.tap()
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertTrue(last.isHittable)
        XCTAssertFalse(first.exists && first.isHittable)
        copy.tap()
        tests.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: 5))
        app.buttons["group-failed"].tap()
        XCTAssertTrue(tests.waitForNonExistence(timeout: 5))
        shoot(app, "status-checks-folded", settled: app.buttons["group-failed"])
        app.navigationBars["Checks"].buttons.element(boundBy: 0).tap()
        app.buttons["Close"].firstMatch.tap()
        let composer = app.buttons["composer-field"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        let field = app.textViews["composer-text"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.press(forDuration: 1)
        let paste = app.descendants(matching: .any)["Paste"].firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        let expected = (1...60).map { "Test \($0) passed" } + ["error: Expected 120 ms", "Process completed with exit code 1."]
        expectation(for: NSPredicate(format: "value == %@", expected.joined(separator: "\n")), evaluatedWith: field)
        waitForExpectations(timeout: 5)
    }

    @MainActor func testUnavailableLogKeepsTheAnnotationAndCloses() {
        let app = status("unavailable")
        expand(app)
        app.buttons["status-checks"].tap()
        let job = app.buttons["check-job-9"].firstMatch
        XCTAssertTrue(job.waitForExistence(timeout: 8))
        job.tap()
        let message = app.staticTexts["Log unavailable"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["Timing assertion failed"].exists)
        XCTAssertFalse(app.buttons["Copy log"].exists)
        shoot(app, "status-log-unavailable", settled: message)
        job.tap()
        XCTAssertTrue(message.waitForNonExistence(timeout: 5))
    }

    @MainActor func testViewOnlySeatSeesGitHubWithoutPostMergeWork() {
        let app = open("later", arguments: ["-fixture-view-only"])
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { pill.label == "Merged, number 12" })
        XCTAssertEqual(pill.value as? String ?? "", "")
        XCTAssertFalse(app.buttons["composer-field"].exists || app.textViews["composer-text"].exists)
        pill.tap()
        XCTAssertTrue(state(app).waitForExistence(timeout: 5))
        expand(app)
        XCTAssertTrue(app.buttons["pull-request-github"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
        XCTAssertFalse(state(app).label.contains("new changes") || (state(app).value as? String)?.contains("new changes") == true)
        XCTAssertFalse(app.staticTexts["Lines changed"].exists)
        XCTAssertFalse(element(app, "status-lines").exists)
        app.buttons["status-files"].tap()
        XCTAssertTrue(app.staticTexts["Only people who can write here see the changes"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["changed-file"].exists)
        shoot(app, "status-view-only-files")
    }

    @MainActor func testFilesPillAndPullRequestMenuOpenTheSameSummary() {
        let app = open("files")
        let pill = app.buttons["session-pull-request"].firstMatch
        XCTAssertTrue(eventually(12) { pill.exists && pill.label == "1 changed file" && pill.value as? String == "20 lines added, 4 lines removed" })
        let summary = app.navigationBars["Workspace status"]
        for fromMenu in [false, true] {
            XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
            if fromMenu {
                app.buttons["More"].firstMatch.tap()
                app.buttons["Pull request"].firstMatch.tap()
            } else {
                pill.tap()
            }
            XCTAssertTrue(summary.waitForExistence(timeout: 5))
            XCTAssertTrue(state(app).waitForExistence(timeout: 5))
            XCTAssertFalse(app.navigationBars["Changes"].exists)
            XCTAssertTrue(app.buttons["status-files"].firstMatch.exists)
            app.buttons["Close"].firstMatch.tap()
            XCTAssertTrue(summary.waitForNonExistence(timeout: 5))
            XCTAssertTrue(pill.isHittable)
        }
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
        captureStatusPair(app, "repositories")
        app.buttons["status-repository"].firstMatch.tap()
        XCTAssertTrue(app.buttons["pull-request-github"].waitForExistence(timeout: 5))
        let web = app.buttons["status-files"].firstMatch
        XCTAssertTrue(web.waitForExistence(timeout: 5))
        XCTAssertTrue(web.label.contains("1") || (web.value as? String)?.contains("1") == true)
        checkStatusTotals(app, files: "1", lines: "3 lines added, 1 line removed")
        web.tap()
        let file = app.buttons["changed-file"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        XCTAssertTrue(file.label.contains("Web.swift"))
        file.tap()
        let webTitle = app.navigationBars["Web.swift"]
        XCTAssertTrue(webTitle.waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'let web = 3'")).firstMatch.waitForExistence(timeout: 8))
        webTitle.buttons.element(boundBy: 0).tap()
        app.navigationBars["Changes"].buttons.element(boundBy: 0).tap()
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        app.buttons.matching(identifier: "status-files").element(boundBy: 1).tap()
        let files = app.navigationBars["Changes"]
        XCTAssertTrue(files.waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "changed-file").count, 1)
        XCTAssertTrue(file.label.contains("List.swift"))
        XCTAssertFalse(file.label.contains("Web.swift"))
        shoot(app, "status-file-list", settled: files)
        files.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
    }
}

extension SessionAsksCase {
    @MainActor func checkStatusTotals(_ app: XCUIApplication, files: String, lines: String) {
        let count = app.buttons["status-files"].firstMatch
        let totals = element(app, "status-lines")
        XCTAssertTrue(eventually { count.exists && count.value as? String == files })
        XCTAssertTrue(eventually { totals.exists && totals.label == "Lines changed" && totals.value as? String == lines })
    }
}

extension SessionCase {
    @MainActor func captureStatusPair(_ app: XCUIApplication, _ name: String, title: String = "Workspace status",
                                      verify: () -> Void = {}) {
        let bar = app.navigationBars[title].firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let screen = app.frame
        func show(half: Bool) {
            if (bar.frame.midY > screen.height * 0.36) != half {
                let grabber = origin.withOffset(CGVector(dx: screen.midX, dy: bar.frame.midY - 32))
                let end = origin.withOffset(CGVector(dx: screen.midX, dy: screen.height * (half ? 0.47 : 0.10)))
                grabber.press(forDuration: 0.1, thenDragTo: end, withVelocity: 520, thenHoldForDuration: 0.3)
            }
            XCTAssertTrue(bar.exists)
            if half { XCTAssertGreaterThan(bar.frame.midY, screen.height * 0.4) }
            else { XCTAssertLessThan(bar.frame.midY, screen.height * 0.3) }
            shoot(app, "status-" + name + (half ? "-half" : "-full"))
            verify()
        }
        show(half: true)
        show(half: false)
    }
}
