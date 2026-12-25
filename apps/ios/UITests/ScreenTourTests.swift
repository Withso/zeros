import XCTest

/// Walks the fixture app's screens and keeps a screenshot of each, named for the design board it should match.
/// CI uploads them, so a change can be compared with the boards without a device.
final class ScreenTourTests: XCTestCase {
    @MainActor private func launch(_ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launch()
        return app
    }

    /// With `settled`, waits until that element stops moving (the timeline scrolls a new card into view) instead of
    /// a fixed pause; at most 5 s, since the tour only records screens.
    @MainActor private func shoot(_ app: XCUIApplication, _ name: String, settled element: XCUIElement? = nil) {
        if let element {
            var last = CGRect.null
            let deadline = Date().addingTimeInterval(5)
            while Date() < deadline {
                let frame = element.frame
                if frame == last, element.isHittable { break }
                last = frame
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
            }
        } else {
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "tour-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// Types once the field has focus; a busy simulator can drop the first tap. The tour only records screens, so it
    /// never fails on a step the behaviour tests already cover.
    @MainActor private func type(_ text: String, into field: XCUIElement) {
        func focused() -> Bool { field.value(forKey: "hasKeyboardFocus") as? Bool == true }
        for _ in 0..<2 where !focused() {
            field.tap()
            for _ in 0..<20 where !focused() { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }
        }
        field.typeText(text)
    }

    @MainActor private func writable(_ app: XCUIApplication) throws {
        app.open(try XCTUnwrap(URL(string:
            "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/33333333-aaaa-4333-8333-333333333333")))
    }

    @MainActor private func workspace(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.buttons["workspace-" + id] }
    private let example = "44444444-4444-4444-8444-444444444444"

    /// A choice leaves the View menu open; a tap beside it closes it.
    @MainActor private func dismissMenu(_ app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.6)).tap()
        _ = app.buttons["Reset"].firstMatch.waitForNonExistence(timeout: 5)
    }

    /// Home's rows as on the board: every state, each grouping of the View menu, compact rows, archived workspaces and
    /// folded groups.
    @MainActor func testHomeRows() {
        let app = launch(["-fixture-lists"])
        let waiting = workspace(app, "70000000-0000-4000-8000-000000000003")
        XCTAssertTrue(waiting.waitForExistence(timeout: 10))
        shoot(app, "home-01-home")
        // Swipe a working row to stop it, as on the Send board.
        let working = workspace(app, "70000000-0000-4000-8000-000000000001")
        working.swipeLeft()
        _ = app.buttons["Stop"].waitForExistence(timeout: 3)
        shoot(app, "home-13-stop-from-list")
        working.swipeRight()
        app.buttons["View options"].tap()
        for (menu, name) in [("Sort", "home-17-sort"), ("Filter", "home-18-filter"), ("Group", "home-23-group"),
                             ("Show", "home-26-show")] {
            app.buttons[menu].firstMatch.tap()
            shoot(app, name)
            // A submenu's own title closes it again.
            app.buttons[menu].firstMatch.tap()
        }
        dismissMenu(app)
        for (path, name) in [(["Sort", "Created"], "home-27-by-created"), (["Sort", "Name"], "home-28-by-name"),
                             (["Sort", "Last updated"], "home-01-by-last-updated"),
                             (["Group", "Status"], "home-38-by-status"), (["Group", "Recency"], "home-39-by-recency"),
                             (["Group", "PR state"], "home-40-by-pr-state"), (["Group", "None"], "home-42-no-groups"),
                             (["Group", "Repository"], "home-01-by-repository"),
                             (["Filter", "Status", "Working"], "home-31-only-working"),
                             (["Group", "Hide empty groups"], "home-44-empty-groups-hidden"),
                             (["Filter", "PR state", "Open"], "home-11-no-matches"), (["Reset"], "home-01-filters-reset"),
                             (["Filter", "Repository", "example/project"], "home-32-one-repository"),
                             (["Reset"], "home-01-filter-reset"),
                             (["Group", "Sub-group", "Status"], "home-43-sub-group"), (["Reset"], "home-01-group-reset"),
                             (["Show", "Project name"], "home-45-project-name"), (["Compact view"], "home-46-compact"),
                             (["Show archived"], "home-48-archived"), (["Reset"], "home-01-reset")] {
            app.buttons["View options"].tap()
            for title in path {
                let option = app.buttons[title].firstMatch
                guard option.waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
                option.tap()
            }
            dismissMenu(app)
            // Archived workspaces are the last group, below the first screen.
            if path == ["Show archived"] { app.swipeUp() }
            shoot(app, name)
            if path == ["Show archived"] { app.swipeDown() }
        }
        app.buttons["group-repository:example/project"].tap()
        shoot(app, "home-05-folded")
        app.buttons["View options"].tap()
        app.buttons["Group"].firstMatch.tap()
        app.buttons["Reorder sections"].tap()
        guard app.buttons["Done"].waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        shoot(app, "home-25-reorder-sections")
        app.buttons["Done"].tap()
        app.tabBars.buttons["Search"].firstMatch.tap()
        shoot(app, "home-07-search")
        let field = app.searchFields.firstMatch
        guard field.waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        type("co", into: field)
        shoot(app, "home-08-search-typing")
        field.typeText("zz")
        shoot(app, "home-49-search-nothing-found")
    }

    @MainActor func testBars() {
        for arguments in [[], ["-split-bar"]] {
            let app = launch(["-fixture-lists"] + arguments), name = arguments.isEmpty ? "bar-two" : "bar-split"
            XCTAssertTrue(workspace(app, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
            shoot(app, name + "-home")
            app.tabBars.buttons["Search"].firstMatch.tap()
            shoot(app, name + "-search")
            let field = app.searchFields.firstMatch
            if field.waitForExistence(timeout: 5) {
                type("co", into: field)
                shoot(app, name + "-words")
            }
            print(app.debugDescription)
            app.terminate()
        }
    }

    /// The View menu's submenus with something on, and what each choice leaves of the list.
    @MainActor func testHomeMenusAndFilters() throws {
        let app = launch(["-fixture-lists"])
        // Words left in a chat, for the filter that shows only those.
        try writable(app)
        XCTAssertTrue(app.buttons["Planning session"].waitForExistence(timeout: 10))
        app.buttons["Planning session"].tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        type("Run the parity tests", into: composer)
        let home = app.tabBars.buttons["Home"].firstMatch
        for _ in 0..<3 where !home.isShown {
            app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
            _ = home.waitForExistence(timeout: 2)
        }
        for (path, menu, list) in [
            (["Compact view"], "home-06-view-menu-with-changes", nil),
            (["Filter", "Status", "Working"], "home-19-filter-status", nil),
            (["Filter", "Repository", "example/project"], "home-20-filter-repository", nil),
            (["Filter", "PR state", "Open"], "home-21-filter-pr-state", "home-33-only-open-pull-requests"),
            (["Filter", "Owner", "Following"], "home-22-filter-owner", "home-34-only-following"),
            (["Group", "Sub-group", "Status"], "home-24-sub-group", nil),
            (["Sort", "Oldest first"], nil, "home-29-oldest-first"),
            (["Sort", "Needs you on top"], nil, "home-30-needs-you-not-on-top"),
            (["Filter", "Unread only"], nil, "home-35-only-unread"),
            (["Filter", "Has unsent draft"], nil, "home-36-only-with-an-unsent-draft"),
            (["Filter", "Status", "Needs you", "Working", "Status", "Repository", "example/project"], nil,
             "home-37-two-filters"),
            (["Group", "Owner"], nil, "home-41-by-owner"),
        ] as [([String], String?, String?)] {
            app.buttons["View options"].tap()
            for title in path {
                let option = app.buttons[title].firstMatch
                guard option.waitForExistence(timeout: 5) else { return XCTFail("No \(title) in \(path)") }
                option.tap()
            }
            if let menu { shoot(app, menu) }
            dismissMenu(app)
            if let list { shoot(app, list) }
            app.buttons["View options"].tap()
            app.buttons["Reset"].firstMatch.tap()
            dismissMenu(app)
        }
    }

    /// Home while its list is on its way: the first time, after changing the organization, and after pulling it down.
    @MainActor func testHomeWhileItLoads() {
        let first = launch(["-fixture-slow-list"])
        XCTAssertTrue(first.buttons["Organization"].waitForExistence(timeout: 10))
        shoot(first, "home-09-loading")
        first.terminate()

        let other = launch(["-fixture-lists", "-fixture-slow-switch"])
        XCTAssertTrue(workspace(other, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
        other.buttons["Organization"].tap()
        XCTAssertTrue(other.buttons["Empty organization"].waitForExistence(timeout: 5))
        other.buttons["Empty organization"].tap()
        shoot(other, "home-04-switching")
        other.terminate()

        let pulled = launch(["-fixture-lists", "-fixture-slow-refresh"])
        XCTAssertTrue(workspace(pulled, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        let list = pulled.collectionViews.firstMatch
        list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
        shoot(pulled, "home-55-pull-to-refresh-loading")
    }

    /// Home at the accessibility text sizes: names wrap, and the mic folded into the + menu.
    @MainActor func testHomeAtLargeText() {
        let app = launch(["-fixture-lists", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityM"])
        XCTAssertTrue(workspace(app, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
        shoot(app, "a11y-02-home-large-text")
        app.tabBars.buttons["Search"].firstMatch.tap()
        shoot(app, "a11y-02-search-large-text")
        app.terminate()
        let bare = launch(["-fixture-unreachable", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        _ = bare.staticTexts["Couldn’t load your workspaces"].waitForExistence(timeout: 10)
        shoot(bare, "a11y-02-could-not-load-largest-text")
    }

    /// The Send board's reading states: a chat read offline from what the phone saved, and a sleeping workspace.
    @MainActor func testReadingStates() throws {
        for (argument, name) in [("-fixture-offline", "send-11-offline"), ("-fixture-asleep", "send-12-asleep")] {
            let app = launch([argument])
            try writable(app)
            let planning = app.buttons["Planning session"]
            if planning.waitForExistence(timeout: 10) {
                planning.tap()
                _ = app.descendants(matching: .any)["chat-notice"].firstMatch.waitForExistence(timeout: 10)
                shoot(app, name)
            }
            app.terminate()
        }
    }

    @MainActor func testHomeAndSettings() {
        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        app.buttons["Organization"].tap()
        shoot(app, "home-02-organization-menu")
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        shoot(app, "settings-01-settings")
        app.buttons["Support"].tap()
        XCTAssertTrue(app.navigationBars["Support"].waitForExistence(timeout: 5))
        shoot(app, "settings-02-support")
        app.navigationBars["Support"].buttons.element(boundBy: 0).tap()
        app.buttons["settings-account"].tap()
        XCTAssertTrue(app.navigationBars["Account"].waitForExistence(timeout: 5))
        shoot(app, "settings-03-account")
        app.navigationBars["Account"].buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        app.navigationBars["Settings"].buttons.element(boundBy: 0).tap()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 5))
        app.buttons["View options"].tap()
        shoot(app, "home-03-view-menu")
        dismissMenu(app)
        app.buttons["New Workspace"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace-draft"].firstMatch.waitForExistence(timeout: 5))
        shoot(app, "new-01-new-workspace")
    }

    @MainActor func testSession() {
        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        XCTAssertTrue(app.buttons["Planning session"].waitForExistence(timeout: 10))
        shoot(app, "session-01-workspace")
        app.buttons["List every MCP server and where it is declared"].tap()
        let run = app.buttons.containing(NSPredicate(format: "label BEGINSWITH %@", "Explored")).firstMatch
        XCTAssertTrue(run.waitForExistence(timeout: 20))
        shoot(app, "chat-01-answer")
        let timeline = app.scrollViews["transcript-timeline"]
        // A row under the bar still reports hittable, so scroll until it sits below the bar.
        let bar = app.navigationBars.firstMatch
        for _ in 0..<6 where !(run.isHittable && run.frame.minY > bar.frame.maxY) { timeline.swipeDown() }
        shoot(app, "chat-02-top")
        run.tap()
        // An edit opens to its diff, as on the board's Steps opened.
        let edit = app.buttons["tool-run-7"]
        if edit.waitForExistence(timeout: 5) { edit.tap() }
        shoot(app, "chat-03-steps-opened")
        let lint = app.buttons["tool-run-8"]
        if lint.waitForExistence(timeout: 5) {
            lint.tap()
            shoot(app, "chat-04-failed-step")
        }
        timeline.swipeUp()
        shoot(app, "chat-05-scrolled")
        app.buttons["session-switcher"].tap()
        let planningChoice = app.buttons["Planning session"]
        XCTAssertTrue(planningChoice.waitForExistence(timeout: 5))
        shoot(app, "chat-06-sessions-menu")
        planningChoice.tap()
        XCTAssertTrue(app.buttons["Workspace menu"].waitForExistence(timeout: 10))
        shoot(app, "chat-07-planning")
        app.buttons["Workspace menu"].tap()
        shoot(app, "chat-08-workspace-menu")
    }

    @MainActor func testMessageActions() {
        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        let footer = app.descendants(matching: .any)["turn-footer"].firstMatch
        guard footer.waitForExistence(timeout: 20) else { return XCTFail("The tour stopped here") }
        shoot(app, "chat-10-answer-footer")
        let answer = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Here’s the result")).firstMatch
        answer.press(forDuration: 1.2)
        guard app.buttons["Select text"].waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        shoot(app, "chat-11-message-menu")
        app.buttons["Select text"].tap()
        if app.textViews["select-text"].waitForExistence(timeout: 5) { shoot(app, "chat-12-select-text") }
    }

    @MainActor func testPlanReview() throws {
        let app = launch()
        try writable(app)
        let session = app.buttons["Plan review"]
        guard session.waitForExistence(timeout: 10) else { return XCTFail("The tour stopped here") }
        session.tap()
        let plan = app.descendants(matching: .any)["plan-card"].firstMatch
        if plan.waitForExistence(timeout: 10) { shoot(app, "chat-13-plan-review", settled: plan) }
    }

    @MainActor func testFinished() {
        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        let run = app.buttons["List every MCP server and where it is declared"]
        guard run.waitForExistence(timeout: 10) else { return XCTFail("The tour stopped here") }
        run.tap()
        if app.descendants(matching: .any)["finished-changes"].firstMatch.waitForExistence(timeout: 20) {
            shoot(app, "chat-16-finished")
        }
    }

    /// The Chat board's Working frame: the turn's steps unfolded, the live one with the Run stream and its time, and
    /// Stop in the composer. The workspace is one you can send to, so the composer shows.
    @MainActor func testWorking() throws {
        let app = launch(["-fixture-working"])
        try writable(app)
        let chat = app.buttons["List every MCP server and where it is declared"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        XCTAssertTrue(app.buttons["tool-run-9"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        shoot(app, "chat-20-working")
    }

    /// The Chat board's Code and tables: wide code and a wide table scroll in their own box with a fade and Expand,
    /// and Expand opens the table on a screen of its own.
    @MainActor func testCodeAndTables() {
        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        let chat = app.buttons["List every MCP server and where it is declared"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let table = app.buttons["Expand table"]
        guard table.waitForExistence(timeout: 20) else { return XCTFail("The tour stopped here") }
        // The chat opens at its end; bring the code above the tables down from under the bar.
        let code = app.buttons["Expand code"]
        let timeline = app.scrollViews["transcript-timeline"]
        let bar = app.navigationBars.firstMatch
        for _ in 0..<4 where code.exists && code.frame.minY < bar.frame.maxY + 8 { timeline.swipeDown(velocity: .slow) }
        shoot(app, "chat-21-code-and-tables", settled: table)
        // With the code in view the table is below the screen.
        for _ in 0..<4 where !table.isHittable { timeline.swipeUp(velocity: .slow) }
        guard table.isHittable else { return XCTFail("The tour stopped here") }
        table.tap()
        let close = app.buttons["Close"]
        if close.waitForExistence(timeout: 5) {
            shoot(app, "chat-22-expanded-table")
            close.tap()
        }
    }

    /// The Accessibility board's Session at large text: a tool row that no longer fits on one line breaks into its
    /// label, file and counts.
    @MainActor func testSessionAtLargeText() {
        let app = launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityM"])
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        let chat = app.buttons["List every MCP server and where it is declared"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let run = app.buttons.containing(NSPredicate(format: "label BEGINSWITH %@", "Explored")).firstMatch
        guard run.waitForExistence(timeout: 20) else { return XCTFail("The tour stopped here") }
        let timeline = app.scrollViews["transcript-timeline"]
        let bar = app.navigationBars.firstMatch
        for _ in 0..<10 where !(run.isHittable && run.frame.minY > bar.frame.maxY) { timeline.swipeDown() }
        run.tap()
        let edit = app.buttons["tool-run-7"]
        guard edit.waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        for _ in 0..<4 where edit.frame.maxY > app.frame.height * 0.6 { timeline.swipeUp(velocity: .slow) }
        shoot(app, "a11y-01-session-large-text", settled: edit)
    }

    @MainActor func testNewActivity() {
        let app = launch(["-fixture-new-activity"])
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        workspace(app, example).tap()
        app.buttons["List every MCP server and where it is declared"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["finished-changes"].firstMatch.waitForExistence(timeout: 20))
        let timeline = app.scrollViews["transcript-timeline"]
        let start = app.descendants(matching: .any)["session-start"].firstMatch
        let bar = app.navigationBars.firstMatch
        for _ in 0..<8 where !(start.exists && start.frame.minY > bar.frame.maxY) { timeline.swipeDown() }
        shoot(app, "chat-17-start-of-session", settled: start)
        let pill = app.buttons["New activity"]
        let deadline = Date().addingTimeInterval(30)
        while !pill.exists, Date() < deadline {
            let top = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            top.press(forDuration: 0.1, thenDragTo: timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)))
            _ = pill.waitForExistence(timeout: 2)
        }
        shoot(app, "chat-18-new-activity", settled: pill)
    }

    @MainActor func testVoice() throws {
        let app = launch(["-fixture-voice"])
        try writable(app)
        let session = app.buttons["Planning session"]
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        let mic = app.buttons["voice"]
        XCTAssertTrue(mic.waitForExistence(timeout: 10))
        mic.tap()
        let words = app.descendants(matching: .any)["voice-transcript"].firstMatch
        _ = words.waitForExistence(timeout: 5)
        let midway = NSPredicate(format: "label CONTAINS %@", "make the")
        _ = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: midway, object: words)], timeout: 5)
        shoot(app, "chat-19-voice")
    }

    @MainActor func testLiveAsks() throws {
        let app = launch()
        try writable(app)
        let session = app.buttons["Needs you"]
        guard session.waitForExistence(timeout: 10) else { return XCTFail("The tour stopped here") }
        session.tap()
        let approval = app.descendants(matching: .any)["approval-card"].firstMatch
        guard approval.waitForExistence(timeout: 10) else { return XCTFail("The tour stopped here") }
        shoot(app, "chat-14-approval", settled: approval)
        app.buttons["Allow once"].tap()
        let question = app.descendants(matching: .any)["question-card"].firstMatch
        if question.waitForExistence(timeout: 10), approval.waitForNonExistence(timeout: 10) {
            shoot(app, "chat-15-question", settled: question)
        }
    }

    @MainActor func testComposer() throws {
        let app = launch(["-fixture-attachments"])
        app.open(try XCTUnwrap(URL(string:
            "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/33333333-aaaa-4333-8333-333333333333")))
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        shoot(app, "send-01-composer")
        composer.tap()
        composer.typeText("Match this layout")
        shoot(app, "send-02-typing")
        let chip = app.buttons["agent-chip"]
        if chip.waitForExistence(timeout: 5) {
            chip.tap()
            shoot(app, "send-03-agent-sheet")
        }
    }

    @MainActor func testSendStates() throws {
        let app = launch()
        try writable(app)
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        type("Run the parity tests", into: composer)
        app.buttons["send"].tap()
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        shoot(app, "send-04-sent")
        type("Then open a PR", into: composer)
        app.buttons["send"].tap()
        let card = app.buttons["queue-card"]
        guard card.waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        shoot(app, "send-05-queued")
        app.scrollViews["transcript-timeline"].swipeUp()
        card.tap()
        shoot(app, "send-06-queue-opened")
        if app.buttons["Send now"].exists { app.swipeDown(velocity: .fast) }
        if app.buttons["stop"].waitForExistence(timeout: 3) {
            app.buttons["stop"].tap()
            shoot(app, "send-07-paused-after-stop")
        }
    }

    @MainActor func testNewSession() throws {
        let app = launch()
        try writable(app)
        let start = app.buttons["new-session"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        shoot(app, "send-08-new-session")
        type("Start the parity run", into: composer)
        app.buttons["send"].tap()
        shoot(app, "send-09-new-session-sent")
    }

    @MainActor func testArchivedSession() throws {
        let app = launch()
        app.open(try XCTUnwrap(URL(string:
            "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/22222222-aaaa-4222-8222-222222222222")))
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        shoot(app, "send-10-archived")
        app.buttons["Workspace menu"].tap()
        if app.buttons["Workspace status"].waitForExistence(timeout: 5) {
            app.buttons["Workspace status"].tap()
            shoot(app, "chat-09-workspace-status")
        }
    }

    /// The Home board's notices, and its screens with nothing to show.
    @MainActor func testHomeStates() throws {
        for (arguments, words, name) in [(["-fixture-offline"], "Offline", "home-12-offline"),
                                         (["-fixture-reconnecting"], "Reconnecting…", "home-52-reconnecting"),
                                         (["-fixture-view-only"], "View only", "home-15-view-only"),
                                         (["-fixture-unreachable"], "Couldn’t load your workspaces", "home-13-could-not-load"),
                                         (["-fixture-unreachable", "-fixture-offline"], "You’re offline", "home-50-offline")] {
            let app = launch(["-fixture-lists"] + arguments)
            _ = app.staticTexts[words].waitForExistence(timeout: 15)
            shoot(app, name)
            app.terminate()
        }
        let stale = launch(["-fixture-lists", "-fixture-stale"])
        XCTAssertTrue(workspace(stale, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
        let list = stale.collectionViews.firstMatch, notice = stale.buttons["Not up to date. Try again"]
        for _ in 0..<3 where !notice.exists {
            list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
                .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
            _ = notice.waitForExistence(timeout: 3)
        }
        shoot(stale, "home-14-not-up-to-date")
        stale.terminate()

        let gone = launch(["-fixture-workspace-removed"])
        try writable(gone)
        _ = gone.staticTexts["This workspace is no longer available"].waitForExistence(timeout: 20)
        shoot(gone, "home-16-no-longer-available")
        gone.terminate()

        let app = launch()
        XCTAssertTrue(workspace(app, example).waitForExistence(timeout: 10))
        guard app.buttons["Organization"].waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        app.buttons["Organization"].tap()
        if app.buttons["Local-only organization"].waitForExistence(timeout: 5) {
            app.buttons["Local-only organization"].tap()
            _ = app.descendants(matching: .any)["cloud-off"].firstMatch.waitForExistence(timeout: 5)
            shoot(app, "home-51-cloud-off")
        }
        guard app.buttons["Organization"].waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        app.buttons["Organization"].tap()
        if app.buttons["Empty organization"].waitForExistence(timeout: 5) {
            app.buttons["Empty organization"].tap()
            _ = app.staticTexts["No workspaces yet"].waitForExistence(timeout: 5)
            shoot(app, "home-10-no-workspaces")
        }
    }

    @MainActor func testNewWorkspaceSteps() {
        let app = launch()
        // A workspace's agents are known once Home has read one you can send in.
        XCTAssertTrue(workspace(app, "33333333-aaaa-4333-8333-333333333333").waitForExistence(timeout: 10))
        app.buttons["New Workspace"].tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        _ = app.buttons["agent-chip"].waitForExistence(timeout: 5)
        type("Plan the next change", into: entry)
        shoot(app, "new-02-typing")
        app.buttons["repository-chip"].tap()
        shoot(app, "new-03-pick-repository")
        if app.buttons["repo-example/project"].waitForExistence(timeout: 5) { app.buttons["repo-example/project"].tap() }
        let branch = app.buttons["branch-chip"]
        if branch.waitForExistence(timeout: 5) {
            branch.tap()
            shoot(app, "new-04-pick-branch")
            if app.buttons["branch-trunk"].waitForExistence(timeout: 5) { app.buttons["branch-trunk"].tap() }
        }
        if app.buttons["agent-chip"].exists {
            app.buttons["agent-chip"].tap()
            shoot(app, "new-05-pick-agent")
        }
    }

    /// The New workspace board's Creating and Couldn't create frames: the session opens at once, its message waiting
    /// in the card.
    @MainActor func testNewWorkspaceWhileItIsMade() {
        for (argument, name) in [("-fixture-slow-create", "new-06-creating"), ("-fixture-create-unreachable", "new-07-not-created")] {
            let app = launch([argument])
            // A workspace's agents are known once Home has read one, so the screen names the agent as on the board.
            XCTAssertTrue(workspace(app, "33333333-aaaa-4333-8333-333333333333").waitForExistence(timeout: 10))
            let start = app.buttons["New Workspace"]
            XCTAssertTrue(start.waitForExistence(timeout: 10))
            start.tap()
            _ = app.buttons["agent-chip"].waitForExistence(timeout: 5)
            let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
            XCTAssertTrue(entry.waitForExistence(timeout: 5))
            app.buttons["repository-chip"].tap()
            if app.buttons["repo-example/project"].waitForExistence(timeout: 10) { app.buttons["repo-example/project"].tap() }
            _ = app.buttons["branch-chip"].waitForExistence(timeout: 5)
            type("Run the parity tests again and fix what fails", into: entry)
            app.buttons["create-workspace"].tap()
            let card = app.buttons["pending-card"]
            _ = card.waitForExistence(timeout: 10)
            if argument == "-fixture-slow-create" { XCTAssertTrue(card.label.contains("Creating workspace"), card.label) }
            // As on the board, the card is open on the message that wasn't sent.
            if argument == "-fixture-create-unreachable", app.buttons["retry-create"].waitForExistence(timeout: 10) {
                card.tap()
            }
            shoot(app, name, settled: card)
            app.terminate()
        }
    }

    @MainActor func testAccessScreens() {
        let start = XCUIApplication()
        start.launchArguments = ["-scripted-sign-in", "-start-animation"]
        start.launch()
        _ = start.buttons["continue"].waitForExistence(timeout: 10)
        shoot(start, "access-01-welcome")
        start.buttons["continue"].tap()
        start.buttons["continue"].tap()
        _ = start.staticTexts["Sign-in didn’t finish"].waitForExistence(timeout: 5)
        shoot(start, "access-05-did-not-finish")
        start.terminate()

        for (arguments, name) in [([], "access-01-not-configured"),
                                  (["-scripted-sign-in", "-scripted-upgrade"], "access-07-update-before-sign-in"),
                                  (["-scripted-sign-in", "-scripted-deletion"], "access-11-waits-for-deletion")] {
            let app = XCUIApplication()
            app.launchArguments = arguments
            app.launch()
            if app.buttons["continue"].waitForExistence(timeout: 5) { app.buttons["continue"].tap() }
            shoot(app, name)
            app.terminate()
        }

        for (argument, name) in [("-scripted-slow-sign-in", "access-04-signing-in"), ("-scripted-offline", "access-12-offline")] {
            let app = XCUIApplication()
            app.launchArguments = ["-scripted-sign-in", argument]
            app.launch()
            XCTAssertTrue(app.buttons["continue"].waitForExistence(timeout: 10))
            if name == "access-04-signing-in" { app.buttons["continue"].tap() }
            shoot(app, name)
            app.terminate()
        }

        let ended = XCUIApplication()
        ended.launchArguments = ["-scripted-sign-in", "-scripted-ended-elsewhere"]
        ended.launch()
        ended.buttons["continue"].tap()
        if ended.buttons["Sign out other sessions"].waitForExistence(timeout: 10) { ended.buttons["Sign out other sessions"].tap() }
        _ = ended.staticTexts["Signed out from another device"].waitForExistence(timeout: 10)
        shoot(ended, "access-08-signed-out")
        ended.terminate()

        let removed = launch(["-fixture-access-removed"])
        _ = removed.buttons["Switch organization"].waitForExistence(timeout: 20)
        shoot(removed, "access-09-access-removed")
        removed.buttons["Switch organization"].tap()
        shoot(removed, "access-09-switch-organization")
        removed.terminate()

        let none = launch(["-fixture-no-organization"])
        _ = none.buttons["Check again"].waitForExistence(timeout: 20)
        shoot(none, "access-10-no-organization")
        none.terminate()

        // No connection as the app opens: Home opens on what an earlier launch saved (Opening the app, offline).
        let offline = launch(["-fixture-offline-launch"])
        _ = offline.staticTexts["Offline"].waitForExistence(timeout: 20)
        shoot(offline, "access-06-offline-launch")
    }
}
