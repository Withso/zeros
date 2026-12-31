import XCTest

final class LaunchTests: XCTestCase {
    @MainActor private func fixtureApp() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        return app
    }

    /// The system back button: the leading item of the screen's navigation bar.
    @MainActor private func backButton(_ app: XCUIApplication) -> XCUIElement {
        app.navigationBars.firstMatch.buttons.element(boundBy: 0)
    }

    /// Drags a sheet down from just above `element`, outside any text: a drag that starts on a text view moves its
    /// text or the keyboard instead of the sheet.
    @MainActor private func dismissSheet(_ app: XCUIApplication, above element: XCUIElement) {
        for _ in 0..<3 where element.exists {
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let start = origin.withOffset(CGVector(dx: app.frame.midX, dy: max(element.frame.minY - 28, 60)))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.6)),
                        withVelocity: .fast, thenHoldForDuration: 0)
            _ = element.waitForNonExistence(timeout: 2)
        }
    }

    /// Home with its workspaces read: each stands under a heading.
    @MainActor private func heading(_ app: XCUIApplication, _ id: String? = nil) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "group-" + (id ?? ""))).firstMatch
    }

    @MainActor private func waitForHome(_ app: XCUIApplication) {
        XCTAssertTrue(heading(app).waitForExistence(timeout: 10))
    }

    /// One of the bottom bar's two places.
    @MainActor private func tab(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        app.buttons["menu-" + name.lowercased()].firstMatch
    }

    /// Opens the View menu, chooses down the path and closes it with a tap beside it: a choice leaves the menu open.
    @MainActor private func choose(_ app: XCUIApplication, _ path: String...) {
        app.buttons["View options"].tap()
        for title in path {
            let option = app.buttons[title].firstMatch
            XCTAssertTrue(option.waitForExistence(timeout: 5), title)
            option.tap()
        }
        let visible = app.buttons[path.last == "Reset" ? "Compact view" : "Reset"].firstMatch
        XCTAssertTrue(visible.waitForExistence(timeout: 5), "The choice closed the menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.6)).tap()
        XCTAssertTrue(visible.waitForNonExistence(timeout: 5))
    }

    /// Home as on the board: every workspace under its repository, what needs you first, its state below its name. A
    /// heading folds its rows away, and the View menu groups them another way.
    @MainActor
    func testHomeGroupsWorkspacesUnderHeadingsThatFold() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-lists")
        app.launchForTest()
        waitForHome(app)
        func row(_ index: Int) -> XCUIElement { app.buttons[String(format: "workspace-70000000-0000-4000-8000-%012d", index)] }
        let project = heading(app, "repository:example/project"), notes = heading(app, "repository:example/notes")
        XCTAssertTrue(row(3).waitForExistence(timeout: 10))
        expect(row(3), label: "Needs input")
        XCTAssertTrue(row(1).label.contains("Working"), row(1).label)
        XCTAssertTrue(row(5).label.contains("Asleep"), row(5).label)
        XCTAssertTrue(row(6).label.contains("ago"), row(6).label)
        XCTAssertEqual(row(6).value as? String, "1 open pull request")
        XCTAssertLessThan(project.frame.midY, row(3).frame.midY)
        // The board's distances: from the bar's buttons to the first heading, and from one workspace to the next.
        // The heading's lower edge is 22 points under its middle; its upper one is cut off at the row's.
        XCTAssertEqual(project.frame.maxY - app.buttons["Organization"].frame.midY, 48 + 22, accuracy: 1.5)
        XCTAssertEqual(row(1).frame.midY - row(3).frame.midY, 62, accuracy: 0.5)
        // Pulled down far, the list keeps its first heading.
        let place = project.frame.midY, list = app.collectionViews.firstMatch
        list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        XCTAssertTrue(eventually { project.isHittable && abs(project.frame.midY - place) < 1 })
        XCTAssertEqual(project.value as? String, "8 workspaces, expanded")
        project.tap()
        XCTAssertTrue(row(3).waitForNonExistence(timeout: 5))
        XCTAssertEqual(project.value as? String, "8 workspaces, collapsed")
        XCTAssertTrue(notes.isHittable && row(2).exists && row(4).exists)
        XCTAssertTrue(row(4).label.contains("Cloud error"), row(4).label)
        waitUntilStill(row(4))
        // Audited folded: with every row, the largest text sizes push some below the screen, and the audit reports text
        // it can no longer see as not resizing.
        try auditNamingIssues(app)
        project.tap()
        XCTAssertTrue(row(3).waitForExistence(timeout: 5))
        choose(app, "Group", "Status")
        app.buttons["View options"].tap()
        let archive = app.buttons["Show archived"].firstMatch
        XCTAssertTrue(archive.waitForExistence(timeout: 5))
        XCTAssertFalse(archive.isEnabled)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.6)).tap()
        XCTAssertTrue(archive.waitForNonExistence(timeout: 5))
        let needsYou = heading(app, "status:needsYou")
        XCTAssertTrue(needsYou.waitForExistence(timeout: 5))
        XCTAssertEqual(needsYou.label, "Needs you")
        // Under a status each row names its repository.
        XCTAssertTrue((row(3).value as? String)?.contains("project") == true)
        XCTAssertLessThan(row(3).frame.midY, heading(app, "status:working").frame.midY)
    }

    /// The View menu's filters: they add up, a repository without a match keeps its heading, and with nothing left Home
    /// says so and offers to take them off.
    @MainActor
    func testFiltersNarrowHomeUntilNothingMatches() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-lists")
        app.launchForTest()
        waitForHome(app)
        func row(_ index: Int) -> XCUIElement { app.buttons[String(format: "workspace-70000000-0000-4000-8000-%012d", index)] }
        XCTAssertTrue(row(3).waitForExistence(timeout: 10))
        choose(app, "Filter", "PR state", "Open")
        XCTAssertTrue(row(3).waitForNonExistence(timeout: 5))
        XCTAssertTrue(row(6).exists)
        XCTAssertEqual(heading(app, "repository:example/notes").value as? String, "0 workspaces, expanded")
        choose(app, "Filter", "Status", "Working")
        let nothing = app.staticTexts["No workspaces match these filters"]
        XCTAssertTrue(nothing.waitForExistence(timeout: 5))
        XCTAssertFalse(heading(app).exists)
        try auditNamingIssues(app)
        app.buttons["Reset filters"].tap()
        XCTAssertTrue(row(3).waitForExistence(timeout: 5))
        XCTAssertFalse(nothing.exists)
    }

    /// Words left in a chat's composer mark its workspace on Home, where the View menu can show only those, and they are
    /// still there when you come back.
    @MainActor
    func testAMessageNotSentMarksItsWorkspace() throws {
        let app = fixtureApp()
        app.launchForTest()
        app.open(try XCTUnwrap(URL(string: "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/33333333-aaaa-4333-8333-333333333333")))
        let field = app.buttons["composer-field"], words = app.textViews["composer-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        XCTAssertTrue(words.waitForExistence(timeout: 5))
        type("Run the parity tests", into: words)
        for _ in 0..<3 where !tab(app, "Home").isShown {
            backButton(app).tap()
            _ = tab(app, "Home").waitForExistence(timeout: 2)
        }
        let row = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        let other = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { (row.value as? String)?.contains("Unsent draft") == true })
        XCTAssertTrue(other.exists)
        choose(app, "Filter", "Has unsent draft")
        XCTAssertTrue(other.waitForNonExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { field.value as? String == "Run the parity tests" })
    }

    /// Sections are dragged by their grip and hidden with a tap, and Home shows them that way once you are done.
    @MainActor
    func testSectionsAreReorderedAndHidden() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-lists")
        app.launchForTest()
        waitForHome(app)
        let project = heading(app, "repository:example/project"), notes = heading(app, "repository:example/notes")
        XCTAssertTrue(notes.waitForExistence(timeout: 10))
        XCTAssertLessThan(project.frame.midY, notes.frame.midY)
        func openSections() {
            app.buttons["View options"].tap()
            app.buttons["Group"].firstMatch.tap()
            app.buttons["Reorder sections"].tap()
        }
        openSections()
        let first = app.buttons["section-repository:example/project"], second = app.buttons["section-repository:example/notes"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertFalse(tab(app, "Home").isShown || app.buttons["New Workspace"].isShown)
        try auditNamingIssues(app)
        let height = second.frame.midY - first.frame.midY
        // Apple's grip stands at the row's end.
        let grip = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: app.frame.maxX - 30, dy: first.frame.midY))
        for _ in 0..<3 where first.frame.midY < second.frame.midY {
            // A busy simulator now and then takes the drag for a touch.
            grip.press(forDuration: 0.5, thenDragTo: grip.withOffset(CGVector(dx: 0, dy: height + 8)),
                       withVelocity: .slow, thenHoldForDuration: 0.3)
            _ = eventually(timeout: 2) { second.frame.midY < first.frame.midY }
        }
        XCTAssertLessThan(second.frame.midY, first.frame.midY)
        first.tap()
        XCTAssertTrue(eventually { first.value as? String == "Hidden" })
        app.buttons["Done"].tap()
        XCTAssertTrue(notes.waitForExistence(timeout: 5))
        XCTAssertFalse(project.exists)
        openSections()
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        first.tap()
        app.buttons["Done"].tap()
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        XCTAssertLessThan(notes.frame.midY, project.frame.midY)
    }

    /// A choice leaves the View menu open, with the check on it; a tap beside it closes it and does nothing else.
    @MainActor
    func testTheViewMenuStaysOpenUntilYouTapBesideIt() throws {
        let app = fixtureApp()
        app.launchForTest()
        waitForHome(app)
        app.buttons["View options"].tap()
        let compact = app.buttons["Compact view"].firstMatch, name = app.buttons["Name"].firstMatch
        let project = app.buttons["Project name"].firstMatch, reset = app.buttons["Reset"].firstMatch
        XCTAssertTrue(compact.waitForExistence(timeout: 5))
        XCTAssertTrue(project.isShown)
        XCTAssertFalse(app.buttons["Show"].exists || reset.exists)
        project.tap()
        XCTAssertTrue(eventually { project.isSelected && reset.isShown })
        compact.tap()
        XCTAssertTrue(eventually { compact.isShown && compact.isSelected && !project.isEnabled && project.isSelected })
        compact.tap()
        XCTAssertTrue(eventually { compact.isShown && !compact.isSelected && project.isEnabled && project.isSelected })
        app.buttons["Sort"].firstMatch.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        XCTAssertTrue(reset.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Last updated"].firstMatch.isSelected && !name.isSelected)
        name.tap()
        XCTAssertTrue(eventually { name.isShown && name.isSelected && !app.buttons["Last updated"].firstMatch.isSelected })
        XCTAssertTrue(app.buttons["A to Z"].firstMatch.isSelected)
        XCTAssertTrue(reset.waitForExistence(timeout: 5))
        reset.tap()
        XCTAssertTrue(eventually { name.isShown && !name.isSelected && !reset.exists })
        app.buttons["Sort"].firstMatch.tap()
        XCTAssertTrue(eventually { project.isSelected && reset.isShown })
        reset.tap()
        XCTAssertTrue(eventually { project.isShown && !project.isSelected && !reset.exists })
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.8)).tap()
        XCTAssertTrue(project.waitForNonExistence(timeout: 5))
        XCTAssertTrue(heading(app).waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["workspace-draft"].exists)
    }

    /// The bottom bar: Search shows what was opened last, finds as you type and keeps what you typed; Home stays where you
    /// scrolled it. The bar leaves while you type and inside a workspace.
    @MainActor
    func testBottomMenuSwitchesBetweenHomeAndSearch() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-lists")
        app.launchForTest()
        waitForHome(app)
        let home = tab(app, "Home"), search = tab(app, "Search")
        func row(_ index: Int) -> XCUIElement {
            app.shownButton(String(format: "workspace-70000000-0000-4000-8000-%012d", index))
        }
        let project = heading(app, "repository:example/project")
        XCTAssertTrue(row(3).waitForExistence(timeout: 10))
        XCTAssertTrue(home.isSelected && !search.isSelected)
        let top = project.frame.minY
        app.swipeUp()
        waitUntilStill(row(5))
        let scrolled = row(5).frame

        search.tap()
        XCTAssertTrue(app.staticTexts["Recent"].waitForExistence(timeout: 5))
        XCTAssertTrue(search.isSelected && !home.isSelected)
        XCTAssertFalse(app.buttons["New Workspace"].isShown || app.buttons["View options"].isShown)
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        // The audit leaves out what stands this close to the bar.
        for chip in ["chip-all", "chip-example/project", "chip-example/notes"] {
            XCTAssertTrue(eventually { app.buttons[chip].readsWellOnGlass }, chip)
        }
        type("parity", into: field)
        XCTAssertTrue(eventually { !row(2).isShown })
        row(1).tap()
        XCTAssertTrue(app.navigationBars["Parity executor"].waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { !home.isShown })
        backButton(app).tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "parity")
        XCTAssertTrue(eventually { row(1).isShown && !row(2).isShown })
        // iOS opens the keyboard again if it was open before, and the bar then stays under it.
        XCTAssertTrue(eventually { field.isShown && home.isShown != app.showsKeyboard })
        type("zz", into: field)
        XCTAssertTrue(app.staticTexts["No results for “parityzz”"].waitForExistence(timeout: 5))
        // Apple's X clears the field and closes the keyboard, and only the workspace just opened is recent.
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["Recent"].waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { row(1).isShown && !row(3).isShown })

        home.tap()
        XCTAssertTrue(row(5).waitForExistence(timeout: 5))
        waitUntilStill(row(5))
        XCTAssertEqual(row(5).frame.minY, scrolled.minY, accuracy: 2)
        // Home once more goes to its top.
        home.tap()
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        waitUntilStill(project)
        XCTAssertEqual(project.frame.minY, top, accuracy: 2)
        // Opened with no words typed, a workspace leads back to the field too.
        search.tap()
        row(1).tap()
        XCTAssertTrue(app.navigationBars["Parity executor"].waitForExistence(timeout: 5))
        backButton(app).tap()
        XCTAssertTrue(eventually { field.isShown && row(1).isShown })
        // Search once more opens the keyboard, and the bar leaves under it.
        search.tap()
        XCTAssertTrue(eventually { field.value(forKey: "hasKeyboardFocus") as? Bool == true && home.isShown != app.showsKeyboard })
        app.buttons["Close"].tap()
        XCTAssertTrue(eventually { home.isShown && search.isSelected })
        // Last, since it changes the text size, at which Home would lose its place.
        try auditNamingIssues(app)
    }

    /// Scrolling what was found closes the keyboard and brings the bar back, and with the iPhone turned while Search is
    /// away with those words, its bar still stands at the bottom.
    @MainActor
    func testSearchKeepsItsPlaceWhenTurned() throws {
        addTeardownBlock { @MainActor in XCUIDevice.shared.orientation = .portrait }
        let app = fixtureApp()
        app.launchArguments.append("-fixture-lists")
        app.launchForTest()
        waitForHome(app)
        let home = tab(app, "Home"), search = tab(app, "Search")
        search.tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        type("parity", into: field)
        func found() -> XCUIElement { app.shownButton("workspace-70000000-0000-4000-8000-000000000001") }
        XCTAssertTrue(eventually { found().isShown })
        // A scroll while the keyboard is still coming doesn't close it.
        _ = eventually { app.showsKeyboard }
        let start = found().coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 120)))
        XCTAssertTrue(eventually { home.isShown && !app.showsKeyboard })
        home.tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(eventually { app.frame.width > app.frame.height })
        // Asked while the iPhone still turns, whether the bar can be tapped is an error.
        waitUntilStill(search)
        search.tap()
        XCTAssertTrue(eventually { found().isShown })
        waitUntilStill(search)
        XCTAssertGreaterThan(search.frame.midY, app.frame.height * 0.75)
    }

    /// Offline, Home keeps what it read and says so; the fixture's reads still answer, as a saved copy would.
    @MainActor
    func testOfflineHomeSaysSo() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-offline")
        app.launchForTest()
        waitForHome(app)
        XCTAssertTrue(app.staticTexts["Offline"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["New Workspace"].exists)
        try auditNamingIssues(app)
    }

    /// A read without an answer keeps the list and says so. A tap reads it again, and then the notice goes.
    @MainActor
    func testAListThatDidNotComeSaysSoUntilATapBringsIt() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-stale")
        app.launchForTest()
        waitForHome(app)
        let list = app.collectionViews.firstMatch, notice = app.buttons["Not up to date. Try again"]
        // The first second's reads still come.
        for _ in 0..<5 where !notice.exists {
            list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
                .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
            _ = notice.waitForExistence(timeout: 3)
        }
        XCTAssertTrue(notice.exists)
        try auditNamingIssues(app)
        notice.tap()
        XCTAssertTrue(notice.waitForNonExistence(timeout: 5))
        waitForHome(app)
    }

    /// Without a Pro seat Home says that you only read, and offers nothing to write in.
    @MainActor
    func testViewOnlyHomeHasNoComposer() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-view-only")
        app.launchForTest()
        waitForHome(app)
        XCTAssertTrue(app.staticTexts["View only"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["New Workspace"].exists)
        try auditNamingIssues(app)
    }

    /// Pulled down, the loader takes the notice's place while the list keeps its line, since a row that comes or goes
    /// under your finger makes the list jump. Closed again, everything is back.
    @MainActor
    func testPullingDownKeepsTheNoticesLine() {
        for loads in [true, false] {
            let app = fixtureApp()
            app.launchArguments += ["-fixture-lists", "-fixture-view-only"] + (loads ? ["-fixture-slow-refresh"] : [])
            app.launchForTest()
            waitForHome(app)
            let notice = app.staticTexts["View only"], project = heading(app, "repository:example/project")
            XCTAssertTrue(notice.waitForExistence(timeout: 5))
            waitUntilStill(project)
            let place = project.frame.midY, list = app.collectionViews.firstMatch
            let pull = {
                list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
                    .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
            }
            if loads {
                // The first second's reads still come.
                for _ in 0..<3 where notice.isHittable {
                    pull()
                    _ = eventually(timeout: 2) { !notice.isHittable }
                }
                XCTAssertTrue(eventually { !notice.isHittable && abs(project.frame.midY - place - 60) < 5 })
            } else {
                pull()
                XCTAssertTrue(eventually { notice.isHittable && abs(project.frame.midY - place) < 1 })
            }
            app.terminate()
        }
    }

    /// Workspaces that come and go while you hold the list pulled down wait until it rests, then all of them are right.
    @MainActor
    func testWorkspacesThatChangeDuringAPullComeWhenTheListRests() {
        let app = fixtureApp()
        app.launchArguments += ["-fixture-lists", "-fixture-changed-list"]
        app.launchForTest()
        waitForHome(app)
        let project = heading(app, "repository:example/project"), list = app.collectionViews.firstMatch
        let gone = app.buttons["workspace-70000000-0000-4000-8000-000000000007"]
        let new = app.buttons["workspace-70000000-0000-4000-8000-000000000008"]
        XCTAssertTrue(gone.waitForExistence(timeout: 5))
        waitUntilStill(project)
        let place = project.frame.midY
        // The first second's reads are still the old list.
        for _ in 0..<3 where !new.exists {
            list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
                .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)),
                       withVelocity: .default, thenHoldForDuration: 1)
            _ = new.waitForExistence(timeout: 3)
        }
        XCTAssertTrue(new.isHittable && !gone.exists)
        XCTAssertTrue(eventually { project.isHittable && abs(project.frame.midY - place) < 1 })
    }

    /// A first read without an answer leaves one line and one button, with nothing to filter or write in.
    @MainActor
    func testAListThatNeverCameOffersToTryAgain() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-unreachable")
        app.launchForTest()
        XCTAssertTrue(app.staticTexts["Couldn’t load your workspaces"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["New Workspace"].exists || app.buttons["View options"].exists)
        try auditNamingIssues(app)
        app.buttons["Try again"].tap()
        XCTAssertTrue(app.staticTexts["Couldn’t load your workspaces"].waitForExistence(timeout: 10))
    }

    /// A workspace that goes while you read a chat in it leaves one line and the way back to a Home without it, and so
    /// does its link.
    @MainActor
    func testAWorkspaceThatIsGoneLeadsBackHome() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-workspace-removed")
        app.launchForTest()
        let link = try XCTUnwrap(URL(string:
            "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/33333333-aaaa-4333-8333-333333333333"))
        app.open(link)
        XCTAssertTrue(app.staticTexts["This chat is no longer available"].waitForExistence(timeout: 20))
        try auditNamingIssues(app)
        // `app.open` starts the app anew on iOS 27, where it doesn't know yet that the workspace is gone.
        XCUIDevice.shared.system.open(link)
        XCTAssertTrue(app.staticTexts["This workspace is no longer available"].waitForExistence(timeout: 10))
        try auditNamingIssues(app)
        app.buttons["Back to Home"].tap()
        waitForHome(app)
        XCTAssertFalse(app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].exists)
    }

    /// No connection as the app opens: Home opens on what an earlier launch saved and says that it is offline (Access
    /// board, Opening the app), and a workspace opened then opens on what was said there.
    @MainActor
    func testOfflineLaunchOpensHomeOnTheSavedCopy() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-offline-launch")
        app.launchForTest()
        waitForHome(app)
        // The notice settles on being offline: a read failing as Home opens can show "Not up to date" first.
        XCTAssertTrue(app.staticTexts["Offline"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Couldn’t load account"].exists)
        try auditNamingIssues(app)
        let row = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["session-timeline"].firstMatch.waitForExistence(timeout: 10), "The saved chat didn’t open")
        XCTAssertFalse(app.buttons["Try again"].exists)
    }

    @MainActor
    func testSettingsShowsTheAccountOrganizationAndSupportDetails() throws {
        let app = fixtureApp()
        app.launchForTest()
        waitForHome(app)
        app.buttons["Organization"].tap()
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        let account = app.descendants(matching: .any)["settings-account"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 5))
        XCTAssertTrue(account.label.contains("ada@example.invalid"))
        let organization = app.buttons["settings-organization"]
        XCTAssertTrue(organization.exists)
        // The fixture has no signed-in native account, so there is nothing to sign out of.
        XCTAssertFalse(app.buttons["Sign out"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["Privacy Policy"].firstMatch.exists)
        XCTAssertTrue(app.descendants(matching: .any)["Terms of Service"].firstMatch.exists)
        try auditNamingIssues(app)
        account.tap()
        XCTAssertTrue(app.navigationBars["Account"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Name and email are changed where you signed up."].exists)
        try auditNamingIssues(app)
        app.navigationBars["Account"].buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        app.buttons["Support"].tap()
        XCTAssertTrue(app.navigationBars["Support"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Version")).firstMatch.exists)
        let copy = app.buttons["copy-details"]
        XCTAssertTrue(copy.exists)
        try auditNamingIssues(app)
        copy.tap()
        let copiedNow = expectation(for: NSPredicate(format: "label CONTAINS %@", "Copied"), evaluatedWith: copy)
        wait(for: [copiedNow], timeout: 5)
        app.navigationBars["Support"].buttons.element(boundBy: 0).tap()
        XCTAssertTrue(organization.waitForExistence(timeout: 5))
        organization.tap()
        app.buttons["Personal"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForNonExistence(timeout: 5))
        waitForHome(app)
    }

    @MainActor
    func testAnOrganizationWithoutCloudSaysSoAndOffersNoNewWorkspace() throws {
        let app = fixtureApp()
        app.launchForTest()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 10))
        app.buttons["Organization"].tap()
        app.buttons["Local-only organization"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["cloud-off"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["No workspaces yet"].exists)
        XCTAssertFalse(app.buttons["New Workspace"].exists)
        XCTAssertFalse(heading(app).exists)
        try auditNamingIssues(app)
    }

    @MainActor
    func testPersonalListsItsWorkspacesWithoutTheArchivedOnes() {
        let app = fixtureApp()
        app.launchForTest()
        app.buttons["Organization"].tap()
        app.buttons["Personal"].tap()
        XCTAssertTrue(app.buttons["workspace-50000000-0000-4000-8000-000000000001"].waitForExistence(timeout: 5))
    }

    /// The View menu regroups and reshapes the rows already loaded: no row is lost, and the order inside a group stays.
    @MainActor
    func testLoadedRowsRegroupAndCompactWithoutChangingPageIdentity() {
        let app = fixtureApp()
        app.launchForTest()
        let earlier = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        let revisited = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(earlier.waitForExistence(timeout: 10))
        XCTAssertTrue(revisited.waitForExistence(timeout: 10))
        XCTAssertLessThan(revisited.frame.midY, earlier.frame.midY)
        // Both fixture rows have a draft pull request: grouped by pull request they share one section, in the same order.
        XCTAssertEqual(earlier.value as? String, "1 draft pull request")
        choose(app, "Group", "PR state")
        XCTAssertTrue(heading(app, "pull-request:draft").waitForExistence(timeout: 5))
        XCTAssertTrue(earlier.exists && revisited.exists)
        XCTAssertLessThan(revisited.frame.midY, earlier.frame.midY)
        XCTAssertTrue(earlier.label.contains("Asleep"))
        choose(app, "Compact view")
        XCTAssertTrue(earlier.waitForExistence(timeout: 5))
        // A compact row has no second line; VoiceOver still hears its state.
        XCTAssertFalse(earlier.label.contains("Asleep"))
        XCTAssertTrue((earlier.value as? String)?.hasPrefix("Asleep") == true)
        let archived = app.buttons["workspace-22222222-aaaa-4222-8222-222222222222"]
        XCTAssertFalse(archived.exists)
        choose(app, "Show archived")
        XCTAssertTrue(heading(app, "archived").waitForExistence(timeout: 5))
        XCTAssertTrue(archived.waitForExistence(timeout: 5))
        XCTAssertLessThan(earlier.frame.midY, archived.frame.midY)
        choose(app, "Reset")
        XCTAssertTrue(heading(app, "repository:example/project").waitForExistence(timeout: 5))
        XCTAssertTrue(earlier.label.contains("Asleep"))
        XCTAssertFalse(archived.exists)
    }

    @MainActor
    func testANewWorkspaceStartsFromHomeWithItsFirstMessage() throws {
        let app = fixtureApp()
        app.launchForTest()
        // The one workspace you can send in, whose agents a new workspace offers too.
        XCTAssertTrue(app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].waitForExistence(timeout: 10))
        app.buttons["New Workspace"].tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        // The agents come from a workspace you made here, as the new one will offer: "Claude · Opus 5.5" on the board.
        expect(app.buttons["agent-chip"], label: "Claude, Opus 5.5")
        // The agent chip arriving reflows the chips; an audit taken mid-animation fails their contrast.
        waitUntilStill(app.buttons["repository-chip"])
        var sheet = app.buttons["repository-chip"].frame.union(app.buttons["create-workspace"].frame)
        // iOS 27's keyboard can come during the audit and lift the sheet. Beside it there is only Home, dimmed.
        if #available(iOS 27, *) { sheet = app.frame }
        try auditNamingIssues(app, insetSheet: sheet)
        type("Plan the next change", into: entry)
        let create = app.buttons["create-workspace"]
        XCTAssertFalse(create.isEnabled)
        app.buttons["repository-chip"].tap()
        let search = app.searchFields.firstMatch
        type("notes", into: search)
        XCTAssertFalse(app.buttons["repo-example/project"].exists)
        app.buttons["repo-example/notes"].tap()
        expect(app.buttons["repository-chip"], label: "example/notes")
        // The draft stays while you choose.
        XCTAssertTrue((entry.value as? String)?.contains("Plan the next change") == true)
        app.buttons["repository-chip"].tap()
        XCTAssertTrue(app.buttons["repo-example/notes"].isSelected)
        app.buttons["repo-example/project"].tap()
        let branch = app.buttons["branch-chip"]
        expect(branch, label: "trunk")
        branch.tap()
        XCTAssertTrue(app.buttons["branch-trunk"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["branch-trunk"].isSelected)
        app.buttons["branch-release/2.0"].tap()
        expect(branch, label: "release/2.0")
        XCTAssertTrue(create.isEnabled)
        create.tap()
        // The new workspace's first session opens with the message on its way.
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        backButton(app).tap()
        waitForHome(app)
        app.buttons["New Workspace"].tap()
        XCTAssertEqual((app.descendants(matching: .any)["workspace-draft"].firstMatch.value as? String)?
            .contains("Plan the next change"), false)
    }

    /// The New workspace board's Creating and Couldn't create frames (Decision 8): sending opens the session at once,
    /// with the message in its card. When no answer comes, it stays there with Retry, which makes the workspace and
    /// turns the screen into its session.
    @MainActor
    func testANewWorkspacesMessageWaitsInItsSessionUntilTheWorkspaceIsMade() throws {
        let app = fixtureApp()
        app.launchArguments.append("-fixture-create-unreachable")
        app.launchForTest()
        let start = app.buttons["New Workspace"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        app.buttons["repository-chip"].tap()
        let project = app.buttons["repo-example/project"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        project.tap()
        expect(app.buttons["branch-chip"], label: "trunk")
        type("Plan the next change", into: entry)
        app.buttons["create-workspace"].tap()
        let place = app.descendants(matching: .any)["pending-start"].firstMatch
        XCTAssertTrue(place.waitForExistence(timeout: 10))
        XCTAssertTrue(place.label.contains("New workspace in project"), place.label)
        expect(app.buttons["pending-title"], label: "New session")
        let card = app.buttons["pending-card"]
        expect(card, label: "Workspace not created", timeout: 10)
        let retry = app.buttons["retry-create"]
        XCTAssertTrue(retry.waitForExistence(timeout: 5))
        waitUntilStill(card)
        try auditNamingIssues(app)
        // Nothing is lost: the message waits in the card, where Edit would put it back in the composer.
        card.tap()
        let edit = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "edit-pending-")).firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Plan the next change"))
            .firstMatch.exists)
        retry.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        XCTAssertFalse(place.exists)
        backButton(app).tap()
        waitForHome(app)
    }

    /// The full audit. Each issue is named in the test log with its element; it still fails the test.
    /// The system navigation bar keeps its own fixed size (its title shows large in the Large Content Viewer instead),
    /// so Dynamic Type findings inside it are always skipped. Its Liquid Glass and the scroll edge effect under it
    /// deliberately fade whatever has scrolled beneath and just below the bar, so Contrast there is the system's, and
    /// skipped too.
    /// `insetSheet` is a sheet at a small height: iOS 26 floats it inset from the screen's edges by drawing it about 4%
    /// smaller (the CI shot measures its "Claude Opus 5.5" at 324 px against 337 px in the chat), so the audit reads its
    /// text as clipped and can't place the text it renders. Now and then it also fails the contrast of text there that
    /// the failure's own crop shows in ink on the dark sheet ("Claude Opus 5.5", run 50335355128).
    @MainActor private func auditNamingIssues(_ app: XCUIApplication, insetSheet: CGRect = .null) throws {
        let bar = app.navigationBars.firstMatch
        // Each read once: on a loaded runner every read is a snapshot of the whole screen, and one has timed out.
        let barBottom = bar.exists ? bar.frame.maxY : nil
        let width = app.frame.width
        // Rows scrolled up past the top of the screen sit at negative y and still reach the audit; they are under
        // the bar too, so both areas reach up from far above the screen.
        let above: CGFloat = -10_000
        let underBar = barBottom.map { CGRect(x: 0, y: above, width: width, height: $0 - above) } ?? .null
        // The bar's scroll edge effect fades a little further down than the bar itself.
        let faded = barBottom.map { CGRect(x: 0, y: above, width: width, height: $0 + 32 - above) } ?? .null
        // The audit also reads what the app hides from VoiceOver: the words of a Home row that an open menu covers.
        func behindMenu(_ element: XCUIElement) -> Bool {
            app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'workspace-' OR identifier BEGINSWITH 'group-'"))
                .allElementsBoundByIndex.contains { $0.frame.contains(element.frame) && !$0.isHittable }
        }
        // Switched off, such as Reset, it has no contrast to keep. iOS 26 names the word, iOS 27 its button.
        func switchedOff(_ element: XCUIElement) -> Bool {
            let button = app.buttons[element.label].firstMatch
            return !element.isEnabled || button.exists && !button.isEnabled
        }
        func systemOwned(_ issue: XCUIAccessibilityAuditIssue) -> Bool {
            // The keyboard's word suggestions are its own cells; an empty one has no description (run 50380507047). iOS 27
            // finds two of its buttons without one.
            if issue.auditType == .sufficientElementDescription,
               ["TUIPredictionViewCell", "UIAlternativeCandidatesButton", "UIScriptSwitcherButton"]
                .contains(where: { issue.detailedDescription.contains($0) }) { return true }
            guard let element = issue.element else { return issue.auditType == .elementDetection && !insetSheet.isNull }
            switch issue.auditType {
            case .dynamicType: return underBar.intersects(element.frame)
            case .contrast:
                return faded.intersects(element.frame) || insetSheet.intersects(element.frame)
                    || issue.readsWellOnGlass || behindMenu(element) || switchedOff(element)
            // Apple's search field cuts its own hint at the largest sizes.
            case .textClipped: return insetSheet.intersects(element.frame) || element.elementType == .searchField
            default: return false
            }
        }
        // The Dynamic Type check resizes the text and reflows the screen while it runs, so everything else is judged
        // first, on the screen as the test left it.
        // Contrast has its own turn: among the others the audit at times doesn't say which element it means.
        let passes: [XCUIAccessibilityAuditType] = [.all.subtracting([.dynamicType, .contrast]), .contrast, .dynamicType]
        // On a slow runner a push, a reflow or the Dynamic Type pass's own resizing can still be settling, which fails
        // whatever it touches: once "High" in white on the black Agent sheet failed Contrast. A real issue is still
        // there once the screen holds still again, so only a finding seen in both rounds fails the test.
        var first: Set<String> = []
        for types in passes {
            try app.performAccessibilityAudit(for: types) { issue in
                if !systemOwned(issue) { first.insert(Self.key(issue)) }
                return true
            }
        }
        guard !first.isEmpty else { return }
        RunLoop.current.run(until: Date().addingTimeInterval(2))
        waitUntilScreenIsStill(app)
        for types in passes { try audit(app, types, seen: first, systemOwned: systemOwned) }
    }

    /// Waits until two screenshots half a second apart are the same, up to 10 s. The Dynamic Type pass steps the
    /// text through its sizes, and a slow runner can still be drawing the screen at another size seconds after it
    /// ends: run 50371412642 recorded the second round's contrast pass on a chat still at a larger size. A blinking
    /// caret never holds still, so a screen with one waits the full 10 s.
    @MainActor private func waitUntilScreenIsStill(_ app: XCUIApplication) {
        var last = app.screenshot().pngRepresentation
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            let now = app.screenshot().pngRepresentation
            if now == last { return }
            last = now
        }
    }

    /// One audit pass that fails the test on each issue the system doesn't own and the first round saw too, naming
    /// every issue in the log.
    @MainActor private func audit(_ app: XCUIApplication, _ types: XCUIAccessibilityAuditType, seen: Set<String>,
                                  systemOwned: @escaping (XCUIAccessibilityAuditIssue) -> Bool) throws {
        try app.performAccessibilityAudit(for: types) { issue in
            let element = issue.element
            if systemOwned(issue) { return true }
            let repeated = seen.contains(Self.key(issue))
            XCTContext.runActivity(named: (repeated ? "Audit issue: " : "Audit issue seen once, not failed: ")
                + "\(issue.compactDescription) on \(element?.elementType.rawValue ?? 0) "
                + "'\(element?.identifier ?? "")' '\(element?.label ?? "")' \(element?.frame ?? .zero)"
                + (element == nil ? " (no element: \(issue.detailedDescription))" : "")) { _ in }
            return !repeated
        }
    }

    /// What makes two findings the same: their kind, and their element's identifier and label (a frame can move a
    /// little between rounds), or what the audit says when it names no element.
    @MainActor private static func key(_ issue: XCUIAccessibilityAuditIssue) -> String {
        guard let element = issue.element else { return "\(issue.auditType.rawValue) \(issue.compactDescription)" }
        return "\(issue.auditType.rawValue) \(element.identifier) \(element.label)"
    }

    /// Taps the field and types once it has focus. A busy simulator can drop the tap, and typing then fails.
    @MainActor private func type(_ text: String, into field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        func focused() -> Bool { field.value(forKey: "hasKeyboardFocus") as? Bool == true }
        for _ in 0..<2 where !focused() {
            field.tap()
            for _ in 0..<20 where !focused() { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }
        }
        XCTAssertTrue(focused(), "“\(field.identifier)” never took focus", file: file, line: line)
        field.typeText(text)
    }

    @MainActor private func expect(_ element: XCUIElement, label: String, timeout: TimeInterval = 5,
                                   file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(eventually(timeout: timeout) { element.exists && element.label.contains(label) },
                      "Expected “\(label)” in “\(element.exists ? element.label : "a missing element")”",
                      file: file, line: line)
    }

    /// Polls by hand and reads once more after the deadline: on a slow runner one snapshot can outlast the wait, and a
    /// predicate expectation then times out although the condition already holds. A tap's result can also land a
    /// moment after the tap returns.
    @MainActor private func eventually(timeout: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return condition()
    }

    /// Losing the organization on screen doesn't sign you out: the Access board's "No access to" screen replaces the
    /// app, and Switch organization opens another one.
    @MainActor
    func testAccessRemovedOffersAnotherOrganization() throws {
        let app = fixtureApp()
        app.launchArguments += ["-fixture-access-removed"]
        app.launchForTest()
        XCTAssertTrue(app.staticTexts["No access to Example organization"].waitForExistence(timeout: 20))
        XCTAssertFalse(heading(app).exists)
        try auditNamingIssues(app)
        // The button opens the menu behind the avatar.
        app.buttons["Switch organization"].tap()
        let empty = app.buttons["Empty organization"]
        XCTAssertTrue(empty.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Example organization"].exists)
        empty.tap()
        // The button itself: its toolbar item carries the same identifier (run 50426178028).
        let organization = app.buttons["Organization"]
        XCTAssertTrue(eventually(timeout: 10) { organization.exists && organization.value as? String == "Empty organization" })
        XCTAssertFalse(app.staticTexts["No access to Example organization"].exists)
    }

    @MainActor
    func testFixtureNavigationReturnsToInvokingWorkspace() throws {
        let app = fixtureApp()
        app.launchForTest()
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        try auditNamingIssues(app)
        let home = XCTAttachment(screenshot: app.screenshot())
        home.name = "Home with fixture data"
        home.lifetime = .keepAlways
        add(home)
        workspace.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        backButton(app).tap()
        XCTAssertTrue(workspace.waitForExistence(timeout: 5))
        app.buttons["New Workspace"].tap()
        // A sheet over Home, as on the board; a swipe down puts it away.
        let draft = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 5))
        dismissSheet(app, above: draft)
        XCTAssertTrue(draft.waitForNonExistence(timeout: 5))
        waitForHome(app)
        app.buttons["Organization"].tap()
        app.buttons["Empty organization"].tap()
        XCTAssertTrue(app.staticTexts["No workspaces yet"].waitForExistence(timeout: 5))
        XCTAssertFalse(heading(app).exists)
    }
}
