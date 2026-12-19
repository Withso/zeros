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

    @MainActor func testWorkingList() {
        let app = launch(["-fixture-lists"])
        let list = app.buttons["list-working"]
        XCTAssertTrue(list.waitForExistence(timeout: 10))
        list.tap()
        XCTAssertTrue(app.staticTexts["Recently finished"].waitForExistence(timeout: 10))
        shoot(app, "home-11-working")
        app.buttons["chip-example/notes"].tap()
        shoot(app, "home-12-working-one-repository")
        // Swipe a working row to stop it, as on the Send board.
        let working = app.buttons["workspace-70000000-0000-4000-8000-000000000002"]
        if working.waitForExistence(timeout: 5) {
            working.swipeLeft()
            _ = app.buttons["Stop"].waitForExistence(timeout: 3)
            shoot(app, "home-13-stop-from-list")
        }
    }

    /// The Home board's lists: a repository's own list with every state a workspace can be in, a list grouped from the
    /// View menu, and a list with nothing in it.
    @MainActor func testListStates() {
        let app = launch(["-fixture-lists"])
        let repository = app.buttons["repository-example/project"]
        XCTAssertTrue(repository.waitForExistence(timeout: 10))
        repository.tap()
        _ = app.buttons["workspace-70000000-0000-4000-8000-000000000006"].waitForExistence(timeout: 10)
        shoot(app, "home-14-repository-states")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        let menu = app.buttons["View options"]
        if menu.waitForExistence(timeout: 10) {
            menu.tap()
            let status = app.buttons["Status"]
            if status.waitForExistence(timeout: 3) {
                status.tap()
                _ = app.staticTexts["Needs you"].waitForExistence(timeout: 5)
                shoot(app, "home-15-grouped-by-status")
            }
        }
    }

    /// A status list with nothing in it. The fixture reads two rows a page; the list reads its later pages on its own
    /// and says it's empty once the last one is in.
    @MainActor func testEmptyList() {
        let app = launch()
        let needsYou = app.buttons["list-needsYou"]
        XCTAssertTrue(needsYou.waitForExistence(timeout: 10))
        needsYou.tap()
        XCTAssertTrue(app.staticTexts["All caught up"].waitForExistence(timeout: 20))
        _ = app.descendants(matching: .any)["load-more"].waitForNonExistence(timeout: 10)
        shoot(app, "home-16-empty-list")
    }

    /// Home at the accessibility text sizes: one card per line, and the mic folded into the + menu.
    @MainActor func testHomeAtLargeText() {
        let app = launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityM"])
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
        shoot(app, "a11y-02-home-large-text")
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
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
        shoot(app, "home-01-home")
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
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 5))
        app.buttons["View options"].tap()
        shoot(app, "home-03-view-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)).tap()
        app.buttons["list-all"].tap()
        XCTAssertTrue(app.buttons["workspace-44444444-4444-4444-8444-444444444444"].waitForExistence(timeout: 10))
        shoot(app, "home-04-all-agents")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let repository = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "repository-")).firstMatch
        if repository.waitForExistence(timeout: 5) {
            repository.tap()
            shoot(app, "home-05-repository")
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        app.buttons["New Workspace"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace-draft"].firstMatch.waitForExistence(timeout: 5))
        shoot(app, "new-01-new-workspace")
    }

    @MainActor func testSession() {
        let app = launch()
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        workspace.tap()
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
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        app.buttons["workspace-44444444-4444-4444-8444-444444444444"].tap()
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        guard app.descendants(matching: .any)["turn-footer"].firstMatch.waitForExistence(timeout: 20) else { return }
        shoot(app, "chat-10-answer-footer")
        let answer = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Here’s the result")).firstMatch
        answer.press(forDuration: 1.2)
        guard app.buttons["Select text"].waitForExistence(timeout: 5) else { return }
        shoot(app, "chat-11-message-menu")
        app.buttons["Select text"].tap()
        if app.textViews["select-text"].waitForExistence(timeout: 5) { shoot(app, "chat-12-select-text") }
    }

    @MainActor func testPlanReview() throws {
        let app = launch()
        try writable(app)
        let session = app.buttons["Plan review"]
        guard session.waitForExistence(timeout: 10) else { return }
        session.tap()
        let plan = app.descendants(matching: .any)["plan-card"].firstMatch
        if plan.waitForExistence(timeout: 10) { shoot(app, "chat-13-plan-review", settled: plan) }
    }

    @MainActor func testFinished() {
        let app = launch()
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        app.buttons["workspace-44444444-4444-4444-8444-444444444444"].tap()
        let run = app.buttons["List every MCP server and where it is declared"]
        guard run.waitForExistence(timeout: 10) else { return }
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
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        app.buttons["workspace-44444444-4444-4444-8444-444444444444"].tap()
        let chat = app.buttons["List every MCP server and where it is declared"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let table = app.buttons["Expand table"]
        guard table.waitForExistence(timeout: 20) else { return }
        // The chat opens at its end; bring the code above the tables down from under the bar.
        let code = app.buttons["Expand code"]
        let timeline = app.scrollViews["transcript-timeline"]
        let bar = app.navigationBars.firstMatch
        for _ in 0..<4 where code.exists && code.frame.minY < bar.frame.maxY + 8 { timeline.swipeDown(velocity: .slow) }
        shoot(app, "chat-21-code-and-tables", settled: table)
        guard table.isHittable else { return }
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
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        workspace.tap()
        let chat = app.buttons["List every MCP server and where it is declared"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        chat.tap()
        let run = app.buttons.containing(NSPredicate(format: "label BEGINSWITH %@", "Explored")).firstMatch
        guard run.waitForExistence(timeout: 20) else { return }
        let timeline = app.scrollViews["transcript-timeline"]
        let bar = app.navigationBars.firstMatch
        for _ in 0..<10 where !(run.isHittable && run.frame.minY > bar.frame.maxY) { timeline.swipeDown() }
        run.tap()
        let edit = app.buttons["tool-run-7"]
        guard edit.waitForExistence(timeout: 5) else { return }
        for _ in 0..<4 where edit.frame.maxY > app.frame.height * 0.6 { timeline.swipeUp(velocity: .slow) }
        shoot(app, "a11y-01-session-large-text", settled: edit)
    }

    @MainActor func testNewActivity() {
        let app = launch(["-fixture-new-activity"])
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        app.buttons["workspace-44444444-4444-4444-8444-444444444444"].tap()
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
        guard session.waitForExistence(timeout: 10) else { return }
        session.tap()
        let approval = app.descendants(matching: .any)["approval-card"].firstMatch
        guard approval.waitForExistence(timeout: 10) else { return }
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
        guard card.waitForExistence(timeout: 5) else { return }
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

    @MainActor func testHomeStates() {
        let offline = launch(["-fixture-offline"])
        XCTAssertTrue(offline.buttons["list-all"].waitForExistence(timeout: 10))
        shoot(offline, "home-06-offline")
        offline.terminate()

        let app = launch()
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
        let search = app.searchFields.firstMatch
        if !search.exists, app.buttons["Search"].exists { app.buttons["Search"].tap() }
        if search.waitForExistence(timeout: 3) {
            // A word the fixture's workspaces match, so the shot shows results as the board does.
            type("notes", into: search)
            shoot(app, "home-07-search")
            search.typeText("zzzz")
            shoot(app, "home-08-search-nothing-found")
            let clear = search.buttons["Clear text"].firstMatch
            if clear.exists { clear.tap() }
            // Cancel ends the search; Close puts the sheet away. Either may need a second tap on a busy simulator.
            for _ in 0..<3 where search.exists {
                for button in [app.buttons["Close"], app.buttons["Cancel"]] where button.exists && button.isHittable {
                    button.tap()
                    break
                }
                _ = search.waitForNonExistence(timeout: 2)
            }
        }
        let archived = app.buttons["archived-list"]
        for _ in 0..<6 where !archived.exists { app.swipeUp() }
        if archived.exists && archived.isHittable {
            archived.tap()
            shoot(app, "home-09-archived")
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        guard app.buttons["Organization"].waitForExistence(timeout: 5) else { return }
        app.buttons["Organization"].tap()
        if app.buttons["Local-only organization"].waitForExistence(timeout: 5) {
            app.buttons["Local-only organization"].tap()
            _ = app.descendants(matching: .any)["cloud-off"].firstMatch.waitForExistence(timeout: 5)
            shoot(app, "home-10-cloud-off")
        }
    }

    @MainActor func testNewWorkspaceSteps() {
        let app = launch()
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
        app.buttons["list-all"].tap()
        // The next page loads on its own as the list's end comes into view.
        _ = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].waitForExistence(timeout: 10)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        // Home comes back with the pop animation; on a slow runner its button isn't there yet.
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 10))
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
            // A workspace's agents are known once a list has loaded one, so the screen names the agent as on the board.
            XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
            app.buttons["list-all"].tap()
            _ = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].waitForExistence(timeout: 10)
            app.navigationBars.buttons.element(boundBy: 0).tap()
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
        let unconfigured = XCUIApplication()
        unconfigured.launch()
        _ = unconfigured.staticTexts["Sign-in isn't available in this build"].waitForExistence(timeout: 10)
        shoot(unconfigured, "access-01-unconfigured")
        unconfigured.terminate()

        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in"]
        app.launch()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        shoot(app, "access-02-welcome")
        signIn.tap()
        signIn.tap()
        _ = app.staticTexts["Sign-in didn’t finish. Try again."].waitForExistence(timeout: 5)
        shoot(app, "access-03-sign-in-refused")
        app.terminate()

        let upgrade = XCUIApplication()
        upgrade.launchArguments = ["-scripted-sign-in", "-scripted-upgrade"]
        upgrade.launch()
        upgrade.buttons["continue"].tap()
        _ = upgrade.staticTexts["Update required"].waitForExistence(timeout: 5)
        shoot(upgrade, "access-04-update-required")
        upgrade.terminate()

        let ended = XCUIApplication()
        ended.launchArguments = ["-scripted-sign-in", "-scripted-ended-elsewhere"]
        ended.launch()
        ended.buttons["continue"].tap()
        if ended.buttons["Sign out other sessions"].waitForExistence(timeout: 10) { ended.buttons["Sign out other sessions"].tap() }
        _ = ended.buttons["sign-in-again"].waitForExistence(timeout: 10)
        shoot(ended, "access-05-signed-out")
        ended.terminate()

        let removed = launch(["-fixture-access-removed"])
        _ = removed.buttons["switch-organization"].waitForExistence(timeout: 20)
        shoot(removed, "access-06-access-removed")
        removed.terminate()

        // No connection as the app opens: Home opens on what an earlier launch saved (Opening the app, offline).
        let offline = launch(["-fixture-offline-launch"])
        _ = offline.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Offline · saved")).firstMatch
            .waitForExistence(timeout: 20)
        shoot(offline, "access-07-offline-launch")
    }
}
