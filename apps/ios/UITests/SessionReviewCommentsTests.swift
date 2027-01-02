import XCTest

final class SessionReviewCommentsTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func comments(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-review-comments"] + arguments
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15))
        press(app.buttons["More"].firstMatch)
        press(app.buttons["Pull request"].firstMatch)
        if arguments.contains("-fixture-review-retry") {
            press(app.buttons["Try again"].firstMatch)
        }
        expand(app)
        let activity = app.buttons["status-activity"].firstMatch
        XCTAssertTrue(activity.waitForExistence(timeout: 10))
        reach(activity, in: app)
        press(activity)
        XCTAssertTrue(app.navigationBars["Activity"].waitForExistence(timeout: 5))
        return app
    }

    /// At the largest text a row can stand below the screen, or under the button at the bottom.
    @MainActor private func reach(_ row: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<5 where !row.isHittable || row.frame.maxY > app.frame.height * 0.84 { app.swipeUp(velocity: .slow) }
    }

    /// One comment, opened from the pull request's activity: its words end under the file's name.
    @MainActor func testACommentEndsUnderItsTitle() throws {
        let app = comments("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        let first = element(app, "review-github:T1")
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        reach(first, in: app)
        press(first)
        let bar = app.navigationBars["ActivityLead.swift"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "yes, the Mac has the same").waitForExistence(timeout: 5))
        try checkEndsUnderTitle(app, in: app, after: bar.buttons.element(boundBy: 0), pulling: -45, pulls: 4,
                                picture: "session-157-under-the-title")
    }

    @MainActor private func expand(_ app: XCUIApplication) {
        // Drag by the title all the way up. A short swipe can leave the last comment below the half sheet.
        let corner = app.coordinate(withNormalizedOffset: .zero), middle = app.frame.width / 2
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        corner.withOffset(CGVector(dx: middle, dy: close.frame.midY))
            .press(forDuration: 0.05, thenDragTo: corner.withOffset(CGVector(dx: middle, dy: 40)))
    }

    @MainActor func testAddThreadFromMenuAndPageThenOpenTheTileAndSend() {
        let app = comments()
        let first = element(app, "review-github:T1")
        XCTAssertTrue(first.waitForExistence(timeout: 8), "The checks arrived but the review thread is missing")
        XCTAssertTrue(first.label.contains("ActivityLead.swift, line 42"))
        XCTAssertTrue(first.label.contains("2 replies"))
        XCTAssertTrue(first.label.contains("from Easing"))
        XCTAssertFalse(first.label.contains("<!--"))
        XCTAssertTrue(element(app, "review-comment:5").waitForExistence(timeout: 5))
        XCTAssertFalse(element(app, "review-github:done").exists)
        shoot(app, "session-155-comments", settled: first)
        hold(first)
        XCTAssertTrue(app.buttons["Copy"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Open on GitHub"].firstMatch.exists)
        shoot(app, "session-156-comment-menu")
        press(app.buttons["Add to chat"].firstMatch)
        press(first)
        let title = app.navigationBars["ActivityLead.swift"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "it is 40 ms slower").waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "yes, the Mac has the same").waitForExistence(timeout: 5))
        shoot(app, "session-157-replies")
        press(app.buttons["Add to chat"].firstMatch)
        press(title.buttons.element(boundBy: 0))
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        if app.navigationBars["Activity"].exists { press(app.navigationBars["Activity"].buttons.element(boundBy: 0)) }
        press(app.buttons["Close"].firstMatch)

        let tiles = app.descendants(matching: .any).matching(identifier: "composer-tile")
        let tile = tiles.firstMatch
        XCTAssertTrue(eventually(15) { tile.exists && tile.value as? String == "ActivityLead.swift, line 42" })
        XCTAssertEqual(tiles.count, 1)
        XCTAssertTrue(tile.label.hasPrefix("reviewer: use the shared timing"))
        press(tile)
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "yes, the Mac has the same").waitForExistence(timeout: 5))
        if app.navigationBars["Activity"].exists { press(app.navigationBars["Activity"].buttons.element(boundBy: 0)) }
        press(app.buttons["Close"].firstMatch)
        type("can you fix this one?", into: app.textViews["composer-text"])
        shoot(app, "composer-23-review-comment", settled: tile)
        press(app.buttons["composer-send"])
        XCTAssertTrue(tile.waitForNonExistence(timeout: 10))
        XCTAssertTrue(words(app, "can you fix this one?").waitForExistence(timeout: 10))
    }

    @MainActor func testUploadKeepsCodeInsideListsAndQuotesAndDropsHiddenNotes() {
        let app = comments("-fixture-review-fences")
        let first = element(app, "review-github:T1")
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        hold(first)
        press(app.buttons["Add to chat"].firstMatch)
        if app.navigationBars["Activity"].exists { press(app.navigationBars["Activity"].buttons.element(boundBy: 0)) }
        press(app.buttons["Close"].firstMatch)
        let tile = element(app, "composer-tile")
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        type("check these examples", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        XCTAssertTrue(tile.waitForNonExistence(timeout: 10), "The upload lost literal code or included hidden notes")
        XCTAssertTrue(words(app, "check these examples").waitForExistence(timeout: 10))
    }

    @MainActor func testCommitsAndAddAll() {
        let app = comments()
        let commit = words(app, "Adjust spacing")
        XCTAssertTrue(commit.waitForExistence(timeout: 10))
        let first = element(app, "review-github:T1")
        XCTAssertLessThan(commit.frame.minY, first.frame.minY)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'yr. ago'")).firstMatch.exists)
        XCTAssertTrue(commit.label.contains("2h"), commit.label)
        captureStatusPair(app, "activity", title: "Activity")
        press(app.buttons["add-github:T1"].firstMatch)
        press(app.buttons["Add all to chat"].firstMatch)
        press(app.navigationBars["Activity"].buttons.element(boundBy: 0))
        press(app.buttons["Close"].firstMatch)
        // The horizontal collection only exposes visible cells. Remove each expected comment
        // from the end, then check that neither a duplicate nor a commit was added.
        let row = app.collectionViews["composer-tiles"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        shoot(app, "status-added-comments", settled: row)
        for text in ["Looks good on my phone", "this runs on every frame", "use the shared timing"] {
            let remove = app.buttons.matching(NSPredicate(format: "identifier == 'composer-tile-remove' AND label CONTAINS %@", text)).firstMatch
            for _ in 0..<3 where !remove.exists || !remove.isHittable { row.swipeLeft() }
            press(remove)
            XCTAssertTrue(remove.waitForNonExistence(timeout: 5))
        }
        XCTAssertTrue(row.waitForNonExistence(timeout: 5))
        XCTAssertFalse(element(app, "composer-tile").exists)
    }

    @MainActor func testRetryBringsCommentsWithTheChecks() {
        let app = comments("-fixture-review-retry")
        XCTAssertTrue(element(app, "review-github:T1").waitForExistence(timeout: 8))
    }

    @MainActor func testTileKeepsTheReplyThatWillBeSent() {
        let app = comments("-fixture-review-edit")
        let first = element(app, "review-github:T1")
        hold(first)
        press(app.buttons["Add to chat"].firstMatch)
        if app.navigationBars["Activity"].exists { press(app.navigationBars["Activity"].buttons.element(boundBy: 0)) }
        press(app.buttons["Close"].firstMatch)
        let tile = element(app, "composer-tile")
        XCTAssertTrue(eventually(15) { tile.exists && tile.value as? String == "ActivityLead.swift, line 42" })
        press(app.buttons["More"].firstMatch)
        press(app.buttons["Pull request"].firstMatch)
        expand(app)
        XCTAssertTrue(app.buttons["status-activity"].waitForExistence(timeout: 10))
        press(app.buttons["status-activity"].firstMatch)
        XCTAssertTrue(app.navigationBars["Activity"].waitForExistence(timeout: 5))
        press(first)
        XCTAssertTrue(words(app, "Changed on GitHub").waitForExistence(timeout: 5))
        press(app.navigationBars["ActivityLead.swift"].buttons.element(boundBy: 0))
        if app.navigationBars["Activity"].exists { press(app.navigationBars["Activity"].buttons.element(boundBy: 0)) }
        press(app.buttons["Close"].firstMatch)
        press(tile)
        XCTAssertTrue(words(app, "yes, the Mac has the same").waitForExistence(timeout: 5))
        XCTAssertFalse(words(app, "Changed on GitHub").exists)
    }

    @MainActor func testViewOnlyCanReadButCannotAdd() {
        let app = comments("-fixture-view-only")
        let first = element(app, "review-github:T1")
        hold(first)
        let copy = app.buttons["Copy"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Add to chat"].exists)
        press(copy)
        press(first)
        XCTAssertTrue(words(app, "yes, the Mac has the same").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Add to chat"].exists)
    }

    @MainActor func testReviewWithNoFileSurvivesMissingThreads() {
        let app = comments("-fixture-threads-unavailable")
        press(element(app, "review-review:8"))
        XCTAssertTrue(app.navigationBars["Comment"].waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "Keep the timing consistent").waitForExistence(timeout: 5))
    }
}
