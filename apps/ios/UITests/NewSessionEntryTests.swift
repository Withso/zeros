import XCTest

final class NewSessionEntryTests: SessionAsksCase {
    @MainActor private func home(projects: Bool = false, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        if projects { app.launchEnvironment["PROJECTS_EXAMPLE"] = "many" }
        app.launchForTest()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 10))
        return app
    }

    @MainActor func testHomeScreenIconOpensNewSession() {
        continueAfterFailure = false
        let app = home(arguments: ["-fixture-new-typing"])
        let start = app.buttons["New Workspace"]
        let recent = [
            ("workspace-44444444-4444-4444-8444-444444444444", "Example workspace"),
            ("workspace-33333333-aaaa-4333-8333-333333333333", "Recently revisited")
        ]
        for (id, _) in recent {
            let row = app.buttons[id]
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.tap()
            XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
            app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
            XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
        }

        let words = "Review these changes"
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        start.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { app.typingTutorial.exists || app.showsKeyboard })
        if !app.typingTutorial.exists { waitUntilStill(app.keyboards.firstMatch) }
        dismissTypingTutorial(in: app)
        XCTAssertTrue(eventually {
            !app.typingTutorial.exists && app.showsKeyboard && field.value(forKey: "hasKeyboardFocus") as? Bool == true
        })
        func checkDraft(_ expected: String) {
            XCTAssertTrue(eventually(10) {
                app.showsKeyboard && field.value(forKey: "hasKeyboardFocus") as? Bool == true
                    && field.value as? String == expected
            })
            XCTAssertEqual(field.value as? String, expected)
            // Read selectedRange from the live text view without tapping into it.
            let measure = app.buttons["new-session-measure"]
            let before = measure.label
            measure.tap()
            XCTAssertTrue(eventually { measure.label != before })
            XCTAssertTrue(measure.label.hasPrefix("\(expected.utf16.count) 0 "), measure.label)
            XCTAssertTrue(field.value(forKey: "hasKeyboardFocus") as? Bool == true)
        }
        field.typeText(words)
        checkDraft(words)
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Continue draft"].waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { start.value as? String == words })
        XCTAssertEqual(start.value as? String, words)

        let board = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func holdIcon(for duration: TimeInterval) {
            XCTAssertTrue(eventually { !app.showsKeyboard && start.isHittable })
            XCUIDevice.shared.press(.home)
            // SpringBoard may miss Home while the sheet is closing. Only repeat it if the app is still in front.
            if !board.icons.firstMatch.waitForExistence(timeout: 5), app.state == .runningForeground {
                XCUIDevice.shared.press(.home)
            }
            XCTAssertTrue(eventually(10) {
                let state = app.state
                return state == .runningBackground || state == .runningBackgroundSuspended
            })
            XCTAssertTrue(board.icons.firstMatch.waitForExistence(timeout: 10))
            let icon = board.icons["Zeros Alpha"]
            // Home can return to a later page. Start the search from the first page if needed.
            if !icon.waitForExistence(timeout: 1) || !icon.isHittable {
                XCUIDevice.shared.press(.home)
            }
            for _ in 0..<3 {
                if icon.waitForExistence(timeout: 1), icon.isHittable { break }
                board.swipeLeft()
            }
            XCTAssertTrue(icon.waitForExistence(timeout: 5))
            XCTAssertTrue(icon.wait(for: \.isHittable, toEqual: true, timeout: 5))
            waitUntilStill(icon)
            // SpringBoard includes the caption in the icon's accessibility frame.
            icon.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).press(forDuration: duration)
        }

        func action(_ title: String) -> XCUIElement {
            board.descendants(matching: .any).matching(NSPredicate(format: "label == %@", title)).firstMatch
        }
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name
            shot.lifetime = .keepAlways
            add(shot)
        }
        let newSession = action("New session")
        holdIcon(for: 1.2)
        // On a slow simulator SpringBoard can register the hold as a tap and reopen the app.
        if !newSession.waitForExistence(timeout: 5), app.state == .runningForeground {
            holdIcon(for: 1.6)
        }
        XCTAssertTrue(newSession.waitForExistence(timeout: 5))
        XCTAssertTrue(newSession.wait(for: \.isHittable, toEqual: true, timeout: 5))
        for (_, title) in recent {
            XCTAssertTrue(action(title).waitForExistence(timeout: 5), title)
        }
        XCTAssertNotEqual(app.state, .runningForeground)
        capture("tour-outside-icon")
        newSession.tap()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        XCTAssertTrue(app.navigationBars["New session"].waitForExistence(timeout: 8))
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        checkDraft(words)
        capture("tour-outside-icon-open")

        let gate = app.buttons["new-session-write"]
        gate.tap()
        XCTAssertTrue(gate.wait(for: \.label, toEqual: "armed", timeout: 5))
        field.typeText(" and")
        XCTAssertTrue(gate.wait(for: \.label, toEqual: "saving", timeout: 5))
        field.typeText(" keep every word")
        let edited = words + " and keep every word"
        checkDraft(edited)
        XCTAssertEqual(gate.label, "saving")
        for phase in ["writing edits", "saved"] {
            gate.tap()
            XCTAssertTrue(gate.wait(for: \.label, toEqual: phase, timeout: 5))
            checkDraft(edited)
        }

        app.buttons["close-new-session"].tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually { start.value as? String == edited })
        // Relaunch with the same isolated account and cache. SpringBoard cannot supply test arguments.
        app.terminate()
        app.launchForTest()
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { start.value as? String == edited })
        start.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        checkDraft(edited)
        capture("tour-outside-icon-restored")
    }

    @MainActor private func holdProject(_ header: XCUIElement, in app: XCUIApplication) -> XCUIElement? {
        XCTAssertTrue(header.wait(for: \.isHittable, toEqual: true, timeout: 5))
        waitUntilStill(header)
        header.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).press(forDuration: 1.2)
        let start = app.buttons["New session in project"].firstMatch
        guard start.waitForExistence(timeout: 5),
              start.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            XCTFail("The first hold did not present the project menu")
            return nil
        }
        return start
    }

    @MainActor func testCancellingProjectMenuAndDraggingLeaveGroupExpanded() {
        continueAfterFailure = false
        let app = home()
        let header = app.buttons["group-repository:example/project"]
        let row = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        let expanded = header.value as? String
        XCTAssertTrue(expanded?.contains("expanded") == true)
        guard let start = holdProject(header, in: app) else { return }
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).tap()
        XCTAssertTrue(start.waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually { header.isShown && row.isShown })
        XCTAssertEqual(header.value as? String, expanded)

        let touch = header.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5))
        touch.press(forDuration: 0.05, thenDragTo: touch.withOffset(CGVector(dx: 0, dy: 70)))
        waitUntilStill(header)
        XCTAssertTrue(header.isShown && row.isShown)
        XCTAssertEqual(header.value as? String, expanded)
        XCTAssertFalse(start.exists)
        XCTAssertFalse(app.navigationBars["New session"].exists)
    }

    @MainActor func testProjectHeading() {
        continueAfterFailure = false
        let app = home()
        let header = app.buttons["group-repository:example/project"]
        let row = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        for expanded in [true, false] {
            if !expanded { header.tap() }
            let state = expanded ? "expanded" : "collapsed"
            XCTAssertTrue(expanded ? row.waitForExistence(timeout: 5) : row.waitForNonExistence(timeout: 5))
            let before = header.value as? String
            XCTAssertTrue(before?.contains(state) == true)
            guard let start = holdProject(header, in: app) else { return }
            shoot(app, expanded ? "outside-heading" : "outside-heading-collapsed", settled: start)
            start.tap()
            let options = app.buttons["session-options"]
            XCTAssertTrue(options.waitForExistence(timeout: 5))
            XCTAssertTrue(options.label.contains("example/project"))
            if expanded { shoot(app, "outside-project", settled: options) }
            app.buttons["close-new-session"].tap()
            XCTAssertTrue(header.waitForExistence(timeout: 5))
            XCTAssertTrue(header.wait(for: \.isHittable, toEqual: true, timeout: 5))
            XCTAssertEqual(header.value as? String, before)
            XCTAssertEqual(row.exists, expanded)
            shoot(app, expanded ? "outside-heading-return" : "outside-heading-collapsed-return", settled: header)
        }
    }

    @MainActor func testLinksInOpenAndSavedDraft() throws {
        let app = home(projects: true)
        let website = try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/website&branch=release%2F2.0&prompt=Check+links"))
        XCUIDevice.shared.system.open(website)
        let options = app.buttons["session-options"]
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(app.staticTexts["From a link. Read it before you send."].waitForExistence(timeout: 8))
        XCTAssertTrue(options.label.contains("Website") && options.label.contains("release/2.0"))
        XCTAssertEqual(field.value as? String, "Check links")
        shoot(app, "outside-link")
        field.tap()
        field.typeText(" again")
        let other = try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/docs&prompt=Replace"))
        XCUIDevice.shared.system.open(other)
        XCTAssertTrue(app.staticTexts["Your words are kept."].waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Docs"))
        XCTAssertEqual(field.value as? String, "Check links again")
        shoot(app, "outside-kept")
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        app.terminate()
        app.open(website)
        XCTAssertTrue(app.staticTexts["Your words are kept."].waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Check links again")
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/web&prompt=Discard&%72epo=example/docs")))
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        XCTAssertFalse(field.exists)
        app.buttons["New Workspace"].tap()
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Website") && options.label.contains("release/2.0"))
        XCTAssertEqual(field.value as? String, "Check links again")
        XCTAssertFalse(app.staticTexts["Your words are kept."].exists)
        shoot(app, "outside-recovered")
    }

    @MainActor func testReadOnlyExternalEntry() throws {
        for (scenario, line) in [("free", "New workspaces need Pro."),
                                 ("hold", "You’re on hold in Example organization. Ask an owner to free a seat."),
                                 ("off", "Cloud workspaces are off")] {
            let app = XCUIApplication()
            app.launchArguments = ["-fixture-account"]
            app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
            app.launchEnvironment["PROJECTS_EXAMPLE"] = scenario
            app.launchForTest()
            XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 10))
            let link = try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/docs&prompt=Check+links"))
            XCUIDevice.shared.system.open(link)
            let notice = app.staticTexts[line]
            XCTAssertTrue(notice.waitForExistence(timeout: 8))
            let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
            let send = app.buttons["create-workspace"]
            if scenario == "off" {
                XCTAssertFalse(field.exists)
                XCTAssertFalse(send.exists)
                shoot(app, "outside-off")
            } else {
                XCTAssertTrue(field.waitForExistence(timeout: 5))
                let options = app.buttons["session-options"]
                XCTAssertTrue(options.waitForExistence(timeout: 5))
                XCTAssertTrue(options.label.contains("Docs"))
                XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
                XCTAssertTrue(app.showsKeyboard)
                XCTAssertTrue(field.value(forKey: "hasKeyboardFocus") as? Bool == true)
                XCTAssertEqual(field.value as? String, "Check links")
                XCTAssertLessThan(notice.frame.maxY, field.frame.minY)
                XCTAssertTrue(options.isEnabled && app.buttons["voice"].isEnabled && app.buttons["add-attachment"].isEnabled)
                XCTAssertTrue(send.exists && !send.isEnabled)
                shoot(app, "outside-" + scenario)
                type(" again", into: field)
                XCTAssertTrue(eventually { field.value as? String == "Check links again" })
                XCTAssertFalse(send.isEnabled)
                app.buttons["close-new-session"].tap()
                XCTAssertTrue(field.waitForNonExistence(timeout: 5))
                XCTAssertFalse(app.buttons["New Workspace"].exists)
                app.terminate()
                app.open(try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/docs&branch=develop&prompt=Replace")))
                XCTAssertTrue(notice.waitForExistence(timeout: 10))
                XCTAssertTrue(options.waitForExistence(timeout: 5))
                XCTAssertTrue(options.label.contains("Docs") && options.label.contains("develop"))
                XCTAssertEqual(field.value as? String, "Check links again")
                XCTAssertTrue(send.exists && !send.isEnabled)
                shoot(app, "outside-" + scenario + "-kept")
            }
            app.buttons["close-new-session"].tap()
            XCTAssertTrue(app.buttons["Organization"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["New Workspace"].exists)
            XCTAssertFalse(app.staticTexts[line].exists)
            app.terminate()
        }
    }

    @MainActor func testLegacyLinkEnablesSendWhenAccessReturns() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "legacyRestored"
        app.launchForTest()
        XCTAssertTrue(app.buttons["group-repository:example/project"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["New Workspace"].exists)
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/project&prompt=Review")))
        XCTAssertTrue(app.staticTexts["From a link. Read it before you send."].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["session-options"].label.contains("example/project"))
        XCTAssertEqual(app.descendants(matching: .any)["workspace-draft"].firstMatch.value as? String, "Review")
        let send = app.buttons["create-workspace"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        shoot(app, "outside-legacy-restored")
    }

    @MainActor func testMissingProject() throws {
        let app = home(projects: true)
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "zeros-alpha://create?repo=example/tools&prompt=Check+links")))
        let notice = app.staticTexts["You don’t have the project tools."]
        XCTAssertTrue(notice.waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "outside-missing")
        app.buttons["repository-chip"].tap()
        app.buttons["All projects"].firstMatch.tap()
        // The menu has the same projects as the list, so it has to be gone.
        XCTAssertTrue(app.buttons["All projects"].waitForNonExistence(timeout: 5))
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Docs")).firstMatch.tap()
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        XCTAssertFalse(notice.exists)
        XCTAssertEqual(app.descendants(matching: .any)["workspace-draft"].firstMatch.value as? String, "Check links")
        let send = app.buttons["create-workspace"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
    }
}
