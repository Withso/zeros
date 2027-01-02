import XCTest

final class NewSessionStartTests: SessionCase {
    @MainActor private func open(_ app: XCUIApplication) -> XCUIElement {
        app.launchForTest()
        tap(app.buttons["New Workspace"])
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        return field
    }

    @MainActor private func tap(_ item: XCUIElement) {
        XCTAssertTrue(item.waitForExistence(timeout: 5))
        item.tap()
    }

    @MainActor private func picker(_ app: XCUIApplication, capture: Bool = false) {
        tap(app.buttons["session-options"])
        let start = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Start from'")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        if capture { shoot(app, "start-options", settled: start) }
        else { waitUntilStill(start) }
        XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
        start.tap()
        XCTAssertTrue(start.waitForNonExistence(timeout: 5))
        _ = searchField(app)
    }

    @MainActor private func searchField(_ app: XCUIApplication, target: Bool = false) -> XCUIElement {
        let field = app.descendants(matching: .any)[target ? "merge-search" : "start-search"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        // UIKit exposes a standalone UISearchTextField as a text field on some releases.
        XCTAssertTrue(field.elementType == .textField || field.elementType == .searchField)
        XCTAssertEqual(field.label, "Search by name")
        XCTAssertGreaterThanOrEqual(field.frame.height, 44)
        return field
    }

    @MainActor private func checkSearchInk(_ app: XCUIApplication, target: Bool = false) {
        let field = searchField(app, target: target)
        XCTAssertEqual(field.placeholderValue, "Search by name")
        let frame = field.frame
        guard let picture = app.screenshot().image.cgImage else { return XCTFail("Missing search field") }
        let scale = CGFloat(picture.width) / app.frame.width
        // Measure the brightest part of each glyph separately, away from the glass edges.
        for (x, width) in [(10, 23), (38, 108)] {
            let area = CGRect(x: (frame.minX + CGFloat(x)) * scale, y: (frame.midY - 13) * scale,
                              width: CGFloat(width) * scale, height: 26 * scale)
            guard let patch = picture.cropping(to: area) else { return XCTFail("Search outside screen") }
            var bytes = [UInt8](repeating: 0, count: patch.width * patch.height * 4)
            bytes.withUnsafeMutableBytes { buffer in
                CGContext(data: buffer.baseAddress, width: patch.width, height: patch.height, bitsPerComponent: 8,
                          bytesPerRow: 4 * patch.width, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?
                    .draw(patch, in: CGRect(x: 0, y: 0, width: patch.width, height: patch.height))
            }
            let peak = stride(from: 0, to: bytes.count, by: 4).map { Int(bytes[$0]) }.max() ?? 0
            XCTAssertTrue((135...195).contains(peak), "Search ink at \(x) was \(peak)")
        }
    }

    @MainActor private func search(_ app: XCUIApplication, for query: String, rows prefix: String, expected: [String]) {
        let field = searchField(app, target: prefix == "target-")
        tap(field)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        field.typeText(query)
        XCTAssertTrue(app.showsKeyboard)
        XCTAssertEqual(field.value as? String, query)
        let matches = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
        XCTAssertEqual(matches.allElementsBoundByIndex.map { $0.identifier }, expected.map { prefix + $0 })
    }

    @MainActor private func closePicker(_ app: XCUIApplication) {
        let field = searchField(app)
        tap(app.navigationBars["Start from"].buttons["Close"])
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
    }

    @MainActor private func launchPicker(_ flags: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + flags
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        let field = open(app)
        field.tap()
        field.typeText("Review the changes")
        if flags.contains("-fixture-new-attachments") {
            tap(app.buttons["add-attachment"])
            tap(app.buttons["Photos"])
            checkPhoto(app)
        }
        tap(app.buttons["repository-chip"])
        tap(app.buttons["repo-example/project"])
        picker(app, capture: flags.isEmpty)
        return app
    }

    @MainActor func testBranchSearchAndSeparateTarget() {
        let app = launchPicker()
        let trunk = app.buttons["branch-trunk"]
        XCTAssertTrue(trunk.waitForExistence(timeout: 5))
        XCTAssertTrue(trunk.isSelected)
        XCTAssertLessThan(trunk.frame.minY, app.buttons["branch-develop"].frame.minY)
        shoot(app, "start-branches", settled: trunk)
        checkSheetGround(app, at: trunk)
        checkSearchInk(app)
        tap(app.buttons["start-target"])
        let target = app.buttons["target-trunk"]
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        XCTAssertTrue(target.isSelected)
        shoot(app, "start-target", settled: target)
        checkSheetGround(app, at: target)
        checkSearchInk(app, target: true)
        tap(app.buttons["target-develop"])
        XCTAssertTrue(app.buttons["start-target"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["start-target"].value as? String, "develop")
        XCTAssertTrue(trunk.isSelected)
        shoot(app, "start-target-changed")
        search(app, for: "native", rows: "branch-", expected: ["ios-native-menus"])
        XCTAssertFalse(app.buttons["start-target"].exists)
        shoot(app, "start-filtered", settled: app.buttons["branch-ios-native-menus"])
        let field = searchField(app)
        tap(field.buttons.firstMatch)
        XCTAssertTrue(trunk.waitForExistence(timeout: 5))
        search(app, for: "payments", rows: "branch-", expected: [])
        XCTAssertTrue(app.staticTexts["No branch found."].waitForExistence(timeout: 5))
        shoot(app, "start-empty")
        checkSheetGround(app, at: app.staticTexts["No branch found."], below: false)
        tap(field.buttons.firstMatch)
        tap(app.buttons["branch-release/2.0"])
        picker(app)
        XCTAssertTrue(app.buttons["branch-release/2.0"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["branch-release/2.0"].isSelected)
        XCTAssertEqual(app.buttons["start-target"].value as? String, "develop")
        shoot(app, "start-branch-changed")
        closePicker(app)
        tap(app.buttons["close-new-session"])
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        XCTAssertEqual(open(app).value as? String, "Review the changes")
        picker(app)
        let restored = app.buttons["branch-release/2.0"]
        XCTAssertTrue(restored.waitForExistence(timeout: 5))
        XCTAssertTrue(restored.isSelected)
        XCTAssertEqual(app.buttons["start-target"].value as? String, "develop")
        shoot(app, "start-target-restored", settled: restored)
        closePicker(app)
        tap(app.buttons["create-workspace"])
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        shoot(app, "start-target-sent")
    }

    @MainActor func testPullSearchSelectionAndReturnToBranch() {
        let app = launchPicker()
        tap(app.buttons["Pull requests"])
        let pull = app.buttons["start-pull-214"]
        XCTAssertTrue(pull.waitForExistence(timeout: 5))
        XCTAssertLessThan(pull.frame.minY, app.buttons["start-pull-209"].frame.minY)
        XCTAssertTrue(app.buttons["start-pull-201"].label.contains("Draft"))
        shoot(app, "start-pulls", settled: pull)
        checkSheetGround(app, at: pull)
        search(app, for: "#214", rows: "start-pull-", expected: ["214"])
        XCTAssertFalse(app.buttons["start-pull-209"].exists)
        shoot(app, "start-pull-filtered", settled: pull)
        tap(pull)
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("#214"))
        shoot(app, "start-pull-picked", settled: options)
        app.terminate()
        XCTAssertEqual(open(app).value as? String, "Review the changes")
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("#214"))
        picker(app)
        XCTAssertTrue(pull.waitForExistence(timeout: 5))
        XCTAssertTrue(pull.isSelected)
        shoot(app, "start-pull-selected")
        tap(app.buttons["Branches"])
        XCTAssertTrue(app.buttons["start-target"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["start-target"].value as? String, "develop")
        XCTAssertFalse(app.buttons["branch-trunk"].isSelected)
        tap(app.buttons["branch-trunk"])
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertFalse(options.label.contains("#214"))
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor func testSelectedProjectPullSendsAfterLaunch() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "first"
        let field = open(app)
        field.tap()
        field.typeText("Continue the review")
        picker(app, capture: true)
        tap(app.buttons["Pull requests"])
        tap(app.buttons["start-pull-214"])
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Docs") && options.label.contains("#214"))
        tap(app.buttons["close-new-session"])
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        XCTAssertEqual(open(app).value as? String, "Continue the review")
        let send = app.buttons["create-workspace"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(options.label.contains("#214"))
        shoot(app, "start-project-pull-restored", settled: send)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        shoot(app, "start-project-pull-sent")
    }

    @MainActor private func preparePull(_ scenario: String, offline: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-new-attachments"]
        if offline { app.launchArguments.append("-fixture-opening-reconnect") }
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchEnvironment["PROJECTS_EXAMPLE"] = scenario
        let field = open(app)
        field.tap()
        field.typeText("Keep this review")
        tap(app.buttons["add-attachment"])
        tap(app.buttons["Photos"])
        checkPhoto(app)
        picker(app)
        tap(app.buttons["Pull requests"])
        tap(app.buttons["start-pull-214"])
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        return app
    }

    @MainActor private func checkPhoto(_ app: XCUIApplication) {
        let photo = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == 'composer-tile' AND NOT value CONTAINS 'made ready'")).firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 5))
        XCTAssertEqual(photo.value as? String ?? "", "", "The picture has something to say")
    }

    @MainActor private func recovery(_ app: XCUIApplication, _ line: String, _ action: String, shot: String) -> XCUIElement {
        let message = app.staticTexts[line]
        XCTAssertTrue(message.waitForExistence(timeout: 15))
        let button = app.buttons.matching(NSPredicate(format: "label == %@", action)).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        for other in ["Pick another", "Check again", "Open session", "Merge into"] where other != action {
            XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label == %@", other)).firstMatch.exists, other)
        }
        XCTAssertFalse(app.staticTexts["Docs"].exists)
        XCTAssertFalse(app.staticTexts["example/project"].exists)
        let create = app.buttons["create-workspace"]
        if app.descendants(matching: .any)["pending-title"].firstMatch.exists {
            XCTAssertFalse(create.exists)
        } else {
            XCTAssertTrue(create.exists)
            XCTAssertFalse(create.isEnabled)
        }
        shoot(app, shot, settled: button)
        XCTAssertEqual(button.frame.height, 44, accuracy: 1, "36 high, with a full-size target")
        return button
    }

    @MainActor private func chooseNestedTarget(_ app: XCUIApplication) {
        tap(app.buttons["start-target"])
        tap(app.buttons["target-develop"])
        let target = app.buttons["start-target"]
        XCTAssertTrue(target.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertEqual(target.value as? String, "develop")
        XCTAssertTrue(app.navigationBars["Start from"].exists)
    }

    @MainActor func testClosedPullBeforeCreationPicksAnotherWithoutLosingPhoto() {
        let app = preparePull("first")
        tap(app.buttons["close-new-session"])
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "closedPull"
        let field = open(app)
        let pick = recovery(app, "#214 isn’t open any more.", "Pick another", shot: "start-pull-closed")
        checkPhoto(app)
        pick.tap()
        XCTAssertTrue(app.navigationBars["Start from"].waitForExistence(timeout: 5))
        _ = searchField(app)
        tap(app.buttons["Branches"])
        let main = app.buttons["branch-main"]
        XCTAssertTrue(main.wait(for: \.isHittable, toEqual: true, timeout: 5))
        shoot(app, "start-repair-picker", settled: main)
        chooseNestedTarget(app)
        tap(app.buttons["branch-main"])
        XCTAssertEqual(field.value as? String, "Keep this review")
        checkPhoto(app)
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
    }

    @MainActor func testWaitingPullClosesBeforeFirstPostOnRelaunch() {
        let app = preparePull("first", offline: true)
        tap(app.buttons["create-workspace"])
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.contains("Waiting for connection"))
        tap(app.navigationBars.firstMatch.buttons.element(boundBy: 0))
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let id = row.identifier
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-new-attachments"]
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "closedPull"
        app.launchForTest()
        tap(app.buttons[id])
        let pick = recovery(app, "#214 isn’t open any more.", "Pick another", shot: "after-pull-closed")
        XCTAssertTrue(app.staticTexts["Keep this review"].exists)
        checkPhoto(app)
        pick.tap()
        XCTAssertTrue(app.navigationBars["Start from"].waitForExistence(timeout: 5))
        _ = searchField(app)
        tap(app.buttons["Branches"])
        let main = app.buttons["branch-main"]
        XCTAssertTrue(main.wait(for: \.isHittable, toEqual: true, timeout: 5))
        shoot(app, "after-repair-picker", settled: main)
        tap(app.buttons["branch-main"])
        XCTAssertFalse(app.buttons["session-title"].exists)
        tap(app.buttons["retry-create"])
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        let sent = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label == 'You said: Keep this review'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 15))
    }

    @MainActor func testUnconfirmedPullOffersOnlyCheckAgain() {
        let app = preparePull("unconfirmedPull")
        tap(app.buttons["create-workspace"])
        let check = recovery(app, "Couldn’t check #214.", "Check again", shot: "start-pull-unconfirmed")
        checkPhoto(app)
        check.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }

    @MainActor func testClosedPullOpensTheUnsentSessionDraft() {
        let app = preparePull("closedAfterCreate")
        tap(app.buttons["create-workspace"])
        let line = "#214 was closed after the workspace was made."
        _ = recovery(app, line, "Open session", shot: "start-pull-kept")
        checkPhoto(app)
        tap(app.navigationBars.firstMatch.buttons.element(boundBy: 0))
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        tap(row)
        let session = app.buttons["open-unsent"]
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts[line].exists)
        session.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        let composer = app.textViews["composer-text"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertEqual(composer.value as? String, "Keep this review")
        XCTAssertFalse(app.staticTexts["You said: Keep this review"].exists)
        // The session owns a composer tile. A ready still picture has no progress or wait value.
        let tiles = app.buttons.matching(identifier: "composer-tile")
        let photo = tiles.matching(NSPredicate(format: "label == 'Photo' AND (value == nil OR value == '')")).firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 5))
        XCTAssertEqual(tiles.count, 1)
        XCTAssertTrue(photo.isHittable)
        XCTAssertTrue(app.buttons["composer-send"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(composer.value as? String, "Keep this review")
        XCTAssertFalse(app.staticTexts["You said: Keep this review"].exists)
        shoot(app, "start-pull-draft", settled: photo)
    }

    @MainActor func testForksAreExcludedOnce() {
        let app = launchPicker(["-fixture-start-forks"])
        tap(app.buttons["Pull requests"])
        XCTAssertTrue(app.buttons["start-pull-214"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["start-pull-201"].exists)
        XCTAssertEqual(app.staticTexts.matching(identifier: "Pull requests from forks aren’t supported yet.").count, 1)
        shoot(app, "start-forks")
        checkSheetGround(app, at: app.buttons["start-pull-214"])
    }

    @MainActor func testLegacyProjectDisclosureOpensTheRepositorySheetDirectly() {
        let app = launchPicker()
        closePicker(app)
        tap(app.buttons["session-options"])
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Project'")).firstMatch)
        let repo = app.buttons["repo-example/project"]
        XCTAssertTrue(repo.waitForExistence(timeout: 5))
        XCTAssertTrue(repo.isSelected)
        shoot(app, "start-repository-return", settled: repo)
        repo.tap()
        picker(app)
        XCTAssertTrue(app.buttons["branch-trunk"].waitForExistence(timeout: 5))
    }

    @MainActor func testRetryAndUseProjectDefaultAfterReadFailure() {
        let app = launchPicker(["-fixture-start-offline"])
        XCTAssertTrue(app.staticTexts["Couldn’t load branches."].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["No branch found."].exists)
        shoot(app, "start-unavailable")
        XCTAssertLessThan(app.staticTexts["Couldn’t load branches."].frame.midY, app.frame.midY)
        XCTAssertGreaterThanOrEqual(app.buttons["Try again"].frame.height, 44)
        checkSheetGround(app, at: app.buttons["Try again"], below: false)
        closePicker(app)
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
        picker(app)
        tap(app.buttons["Try again"])
        XCTAssertTrue(app.buttons["branch-trunk"].waitForExistence(timeout: 5))
        shoot(app, "start-retried")
    }

    @MainActor func testRemovedSavedBranchGetsTheServerAnswerBeforeReplacement() {
        let app = launchPicker()
        tap(app.buttons["branch-release/2.0"])
        tap(app.buttons["close-new-session"])
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.launchArguments.append("-fixture-start-removed")
        XCTAssertEqual(open(app).value as? String, "Review the changes")
        let send = app.buttons["create-workspace"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertFalse(app.staticTexts["Branch release/2.0 is gone."].exists)
        shoot(app, "start-saved-before-check", settled: send)
        send.tap()
        let error = app.staticTexts["Branch release/2.0 is gone."]
        XCTAssertTrue(error.waitForExistence(timeout: 10))
        shoot(app, "start-saved-gone", settled: error)
        tap(app.buttons["Pick another"])
        chooseNestedTarget(app)
        tap(app.buttons["branch-trunk"])
        XCTAssertTrue(error.waitForNonExistence(timeout: 5))
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        picker(app)
        XCTAssertTrue(app.buttons["branch-trunk"].wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertEqual(app.buttons["start-target"].value as? String, "develop")
        closePicker(app)
        tap(send)
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }

    @MainActor func testCappedSearchAndConfirmedMissingBranch() {
        let app = launchPicker(["-fixture-start-full"])
        search(app, for: "missing-name", rows: "branch-", expected: ["missing-name"])
        let row = app.buttons["branch-missing-name"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        shoot(app, "start-typed", settled: row)
        checkSheetGround(app, at: row, below: false)
        row.tap()
        tap(app.buttons["create-workspace"])
        XCTAssertTrue(app.staticTexts["Branch missing-name is gone."].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        XCTAssertEqual(app.descendants(matching: .any)["workspace-draft"].firstMatch.value as? String, "Review the changes")
        shoot(app, "start-gone")
        tap(app.buttons["Pick another"])
        tap(app.buttons["branch-trunk"])
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
        shoot(app, "start-replaced")
        tap(app.buttons["create-workspace"])
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }

    @MainActor func testUnverifiedTargetRequiresANewDestinationForTheSameCreate() {
        let app = launchPicker(["-fixture-start-full", "-fixture-new-attachments"])
        tap(app.buttons["start-target"])
        search(app, for: "unlisted-target", rows: "target-", expected: ["unlisted-target"])
        tap(app.buttons["target-unlisted-target"])
        closePicker(app)
        tap(app.buttons["create-workspace"])
        let pick = recovery(app, "Couldn’t check the branch to merge into.", "Pick another", shot: "start-target-unconfirmed")
        XCTAssertFalse(app.buttons["session-title"].exists)
        XCTAssertTrue(app.staticTexts["Review the changes"].exists)
        checkPhoto(app)
        pick.tap()
        XCTAssertTrue(app.navigationBars["Merge into"].waitForExistence(timeout: 5))
        _ = searchField(app, target: true)
        let branch = app.buttons["target-develop"]
        XCTAssertTrue(branch.wait(for: \.isHittable, toEqual: true, timeout: 5))
        shoot(app, "start-target-repair-picker", settled: branch)
        search(app, for: "dev", rows: "target-", expected: ["develop"])
        tap(app.buttons["target-develop"])
        tap(app.buttons["Check again"])
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        shoot(app, "start-target-corrected")
    }

    @MainActor func testPullRequestsHaveTheirWholeTitlesAtTheLargestText() {
        let app = launchPicker(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        tap(app.buttons["Pull requests"])
        let pull = app.buttons["start-pull-214"]
        XCTAssertTrue(pull.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(pull.frame.height, 110, "The title stands over the number")
        XCTAssertTrue(pull.isHittable)
        shoot(app, "start-pulls-largest", settled: pull)
    }

    @MainActor func testLargeTypeRestoresBranchAndSends() throws {
        let app = launchPicker(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let row = app.buttons["branch-develop"]
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(row.frame.height, 44)
        XCTAssertTrue(row.label.contains("develop"))
        let longName = app.buttons["branch-ios-native-menus"]
        XCTAssertEqual(longName.label, "ios-native-menus")
        XCTAssertTrue(longName.isHittable)
        XCTAssertLessThanOrEqual(longName.frame.height, row.frame.height + 1)
        let target = app.buttons["start-target"]
        XCTAssertEqual(target.label, "Merge into")
        XCTAssertEqual(target.value as? String, "trunk")
        XCTAssertGreaterThan(target.frame.height, row.frame.height)
        shoot(app, "start-large", settled: row)
        checkSheetGround(app, at: row, below: false)
        // VoiceOver reads the complete names even when their visible text is clipped.
        let nameFrame = longName.frame, targetFrame = target.frame
        try app.performAccessibilityAudit(for: .textClipped) { issue in
            guard let element = issue.element else { return false }
            return !nameFrame.intersects(element.frame) && !targetFrame.intersects(element.frame)
        }
        row.tap()
        tap(app.buttons["close-new-session"])
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        XCTAssertEqual(open(app).value as? String, "Review the changes")
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("develop"))
        let send = app.buttons["create-workspace"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        shoot(app, "start-restored", settled: send)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }
}
