import XCTest

/// Walks the fixture app's screens and keeps a screenshot of each, named for the design board it should match.
/// CI uploads them, so a change can be compared with the boards without a device.
final class ScreenTourTests: XCTestCase {
    @MainActor private func launch(_ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchForTest()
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
        _ = app.buttons["Compact view"].firstMatch.waitForNonExistence(timeout: 5)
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
        shoot(app, "home-view-options", settled: app.buttons["Project name"].firstMatch)
        for (menu, name) in [("Sort", "home-17-sort"), ("Filter", "home-18-filter"), ("Group", "home-23-group")] {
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
                             (["Project name"], "home-45-project-name"), (["Compact view"], "home-46-compact"),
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
        app.buttons["menu-search"].firstMatch.tap()
        shoot(app, "home-07-search")
        let field = app.searchFields.firstMatch
        guard field.waitForExistence(timeout: 5) else { return XCTFail("The tour stopped here") }
        type("co", into: field)
        shoot(app, "home-08-search-typing")
        field.typeText("zz")
        shoot(app, "home-49-search-nothing-found")
    }

    /// Going from Home to Search and back moves the glass behind the icons, not the icons.
    @MainActor func testTheIconsStandStillBetweenHomeAndSearch() {
        let app = launch(["-fixture-lists"])
        let icon = app.buttons["menu-search"].firstMatch
        XCTAssertTrue(icon.waitForExistence(timeout: 15))
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        let onHome = icon.frame
        icon.tap()
        XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
        shoot(app, "search-icons-stand-still")
        let shown = app.buttons.matching(identifier: "menu-search").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertEqual(shown?.frame.minY ?? 0, onHome.minY, accuracy: 0.4, "The icons moved up or down")
    }

    /// The View menu's submenus with something on, and what each choice leaves of the list.
    @MainActor func testHomeMenusAndFilters() throws {
        let app = launch(["-fixture-lists"])
        // Words left in a chat, for the filter that shows only those.
        try writable(app)
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 15))
        app.buttons["composer-field"].tap()
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
        type("Run the parity tests", into: app.textViews["composer-text"])
        let home = app.buttons["menu-home"].firstMatch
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

    /// Back in an organization, Home shows its saved list while the server is asked again, which never answers here.
    @MainActor func testSwitchingBackShowsTheSavedList() {
        let app = launch(["-fixture-lists", "-fixture-slow-refresh"])
        let row = workspace(app, "70000000-0000-4000-8000-000000000003")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        for name in ["Empty organization", "Example organization"] {
            app.buttons["Organization"].tap()
            XCTAssertTrue(app.buttons[name].waitForExistence(timeout: 5))
            app.buttons[name].tap()
            if name == "Empty organization" { XCTAssertTrue(row.waitForNonExistence(timeout: 5)) }
        }
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        shoot(app, "home-04-switched-back")
    }

    /// Home at the accessibility text sizes: names wrap, and the mic folded into the + menu.
    @MainActor func testHomeAtLargeText() {
        let app = launch(["-fixture-lists", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityM"])
        XCTAssertTrue(workspace(app, "70000000-0000-4000-8000-000000000003").waitForExistence(timeout: 10))
        shoot(app, "a11y-02-home-large-text")
        app.buttons["menu-search"].firstMatch.tap()
        shoot(app, "a11y-02-search-large-text")
        app.terminate()
        let bare = launch(["-fixture-unreachable", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        _ = bare.staticTexts["Couldn’t load your workspaces"].waitForExistence(timeout: 10)
        shoot(bare, "a11y-02-could-not-load-largest-text")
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
        // The open chat says it of itself, and the link of its workspace.
        _ = gone.staticTexts["This chat is no longer available"].waitForExistence(timeout: 20)
        try writable(gone)
        _ = gone.staticTexts["This workspace is no longer available"].waitForExistence(timeout: 10)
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
        type("Plan the next change", into: entry)
        shoot(app, "new-02-typing")
        app.buttons["repository-chip"].tap()
        shoot(app, "new-03-pick-repository")
        if app.buttons["repo-example/project"].waitForExistence(timeout: 5) { app.buttons["repo-example/project"].tap() }
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        options.tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Start from'")).firstMatch.tap()
        XCTAssertTrue(app.buttons["branch-trunk"].waitForExistence(timeout: 5))
        shoot(app, "new-04-pick-branch")
        app.buttons["branch-trunk"].tap()
        options.tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model'")).firstMatch.tap()
        XCTAssertTrue(app.buttons["Opus 5.5"].waitForExistence(timeout: 5))
        shoot(app, "new-05-pick-agent")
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
            let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
            XCTAssertTrue(entry.waitForExistence(timeout: 5))
            app.buttons["repository-chip"].tap()
            if app.buttons["repo-example/project"].waitForExistence(timeout: 10) { app.buttons["repo-example/project"].tap() }
            XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
            type("Run the parity tests again and fix what fails", into: entry)
            app.buttons["create-workspace"].tap()
            let card = app.buttons["pending-card"]
            _ = card.waitForExistence(timeout: 10)
            if argument == "-fixture-slow-create" { XCTAssertTrue(card.label.contains("Creating the workspace…"), card.label) }
            // As on the board, the card is open on the message that wasn't sent.
            if argument == "-fixture-create-unreachable" {
                XCTAssertTrue(app.buttons["retry-create"].waitForExistence(timeout: 10))
                XCTAssertTrue(card.label.contains("Not sure if it was made"))
                card.tap()
            }
            shoot(app, name, settled: card)
            app.terminate()
        }
    }

    @MainActor func testAccessScreens() {
        let start = XCUIApplication()
        start.launchArguments = ["-scripted-sign-in", "-start-animation"]
        start.launchForTest()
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
            app.launchForTest()
            if app.buttons["continue"].waitForExistence(timeout: 5) { app.buttons["continue"].tap() }
            shoot(app, name)
            app.terminate()
        }

        for (argument, name) in [("-scripted-slow-sign-in", "access-04-signing-in"), ("-scripted-offline", "access-12-offline")] {
            let app = XCUIApplication()
            app.launchArguments = ["-scripted-sign-in", argument]
            app.launchForTest()
            XCTAssertTrue(app.buttons["continue"].waitForExistence(timeout: 10))
            if name == "access-04-signing-in" { app.buttons["continue"].tap() }
            shoot(app, name)
            app.terminate()
        }

        let ended = XCUIApplication()
        ended.launchArguments = ["-scripted-sign-in", "-scripted-ended-elsewhere"]
        ended.launchForTest()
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
