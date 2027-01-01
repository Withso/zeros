import XCTest

/// The chats of a workspace: frames Session 137 to 145, 150 and 153.
final class SessionChatsTests: SessionCase {
    /// A button or menu item whose words begin with `words`; its state or day may follow.
    @MainActor private func item(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch
    }

    @MainActor private func title(_ app: XCUIApplication) -> XCUIElement { app.buttons["session-title"].firstMatch }

    @MainActor private func appears(_ element: XCUIElement, _ words: String, seconds: TimeInterval = 5) {
        XCTAssertTrue(element.waitForExistence(timeout: seconds), words + " didn’t show")
    }

    @MainActor private func openMore(_ app: XCUIApplication) {
        app.buttons["More"].firstMatch.tap()
        appears(app.buttons["Details"].firstMatch, "The menu")
    }

    @MainActor private func openAllChats(_ app: XCUIApplication) {
        title(app).tap()
        let all = app.buttons["All chats"].firstMatch
        appears(all, "All chats")
        all.tap()
        appears(app.navigationBars["Chats"].firstMatch, "The list of chats")
    }

    /// Apple's contrast audit of what stands in the sheet below this bar. The chat behind the sheet is darkened on
    /// purpose, and what scrolls under the bar is blurred. A sheet that isn't full is glass, where the audit names white
    /// words too, so those are measured.
    @MainActor private func auditSheet(_ app: XCUIApplication, _ bar: String) throws {
        let edge = app.navigationBars[bar].firstMatch.frame.maxY
        try app.performAccessibilityAudit(for: .contrast) { issue in
            guard let element = issue.element else { return false }
            return element.frame.minY < edge || element.readsWellOnGlass
        }
    }

    /// Pulls a row to the left just far enough to show its button.
    @MainActor private func reveal(_ row: XCUIElement) {
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -110, dy: 0)), withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    @MainActor func testTheTitleShowsTheChatsAndTheirStates() {
        let app = launch("chats")
        XCTAssertEqual(title(app).label, "iOS native redesign")
        // The name stands there before the chat says that its agent works.
        expectation(for: NSPredicate(format: "value == %@", "zeros, Working rows, Working"), evaluatedWith: title(app))
        waitForExpectations(timeout: 10)
        title(app).tap()
        for (chat, state) in [("Working rows", "Working"), ("Bottom bar", "Needs you"), ("Search field", "Done"), ("Release notes", "Yesterday")] {
            appears(item(app, chat), chat)
            // Before iOS 27 a menu tells a test only an item's first line; the picture shows the second.
            if #available(iOS 27, *) {
                XCTAssertTrue(app.staticTexts[state].firstMatch.exists || item(app, chat).label.contains(state), state)
            }
        }
        XCTAssertTrue(app.buttons["New chat"].firstMatch.exists && app.buttons["All chats"].firstMatch.exists)
        shoot(app, "session-137-title-menu")
        item(app, "Release notes").tap()
        expectation(for: NSPredicate(format: "value CONTAINS %@", "Release notes"), evaluatedWith: title(app))
        waitForExpectations(timeout: 5)
    }

    @MainActor func testAllChatsWithTheirMarksAndClosing() throws {
        let app = launch("chats")
        openAllChats(app)
        XCTAssertTrue(app.staticTexts["iOS native redesign"].firstMatch.exists)
        for chat in ["Working rows", "Bottom bar", "Search field", "Release notes", "First look at the code"] { appears(item(app, chat), chat) }
        XCTAssertTrue(item(app, "Closed chats").label.contains("6"), item(app, "Closed chats").label)
        let working = item(app, "Working rows"), waiting = item(app, "Bottom bar")
        XCTAssertTrue(working.label.hasSuffix("Working") && waiting.label.contains("Needs you"))
        XCTAssertTrue(item(app, "Search field").label.contains("Done"))
        let bar = app.navigationBars["Chats"].firstMatch
        let idle = item(app, "Release notes"), next = item(app, "First look at the code"), closed = item(app, "Closed chats")
        let compact = [working, idle, next, closed]
        waitUntilStill(bar)
        XCTAssertGreaterThan(bar.frame.midY, app.frame.height * 0.4)
        for row in compact {
            XCTAssertTrue(row.isHittable, row.label)
            XCTAssertGreaterThanOrEqual(row.frame.height, 44, row.label)
        }
        XCTAssertLessThan(working.frame.height, waiting.frame.height)
        XCTAssertLessThan(idle.frame.height, waiting.frame.height)
        shoot(app, "open-chats", settled: working)
        try auditSheet(app, "Chats")

        // The medium sheet scales its entire contents. Measure the layout at full height.
        let grabber = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Sheet Grabber'")).firstMatch
        let start = grabber.exists ? grabber.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            : bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.2)
        waitUntilStill(bar)
        XCTAssertLessThan(bar.frame.midY, app.frame.height * 0.25)
        waitUntilStill(working)
        shoot(app, "open-chats-expanded", settled: working)
        for row in compact {
            XCTAssertEqual(row.frame.height, 46, accuracy: 1, row.label)
        }
        XCTAssertEqual(next.frame.midY - idle.frame.midY, 46, accuracy: 1)
        XCTAssertEqual(closed.frame.midY - next.frame.midY, 46, accuracy: 1)
        reveal(idle)
        // The sheet's own X has the same name.
        let close = app.collectionViews.buttons["Close"].firstMatch
        appears(close, "Close")
        shoot(app, "session-138-chats", settled: close)
        close.tap()
        XCTAssertTrue(idle.waitForNonExistence(timeout: 5), "The closed chat stayed")
        XCTAssertTrue(item(app, "Closed chats").label.contains("7"), item(app, "Closed chats").label)
    }

    @MainActor func testClosedChatsCanBeSearchedAndRead() {
        let app = launch("chats")
        openAllChats(app)
        item(app, "Closed chats").tap()
        appears(app.navigationBars["Closed chats"].firstMatch, "Closed chats")
        for chat in ["Try the glass bar", "Pull to refresh timing", "Icon sizes", "Which font on iPhone", "Test on iOS 26", "Names of the menus"] {
            appears(item(app, chat), chat)
        }
        XCTAssertTrue(item(app, "Try the glass bar").label.contains("Closed yesterday"), item(app, "Try the glass bar").label)
        shoot(app, "session-139-closed-chats", settled: item(app, "Names of the menus"))
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("glass")
        XCTAssertTrue(item(app, "Icon sizes").waitForNonExistence(timeout: 5))
        XCTAssertTrue(item(app, "Try the glass bar").exists)
        search.typeText("zz")
        appears(app.staticTexts["No results for “glasszz”"].firstMatch, "No results")
        search.typeText(XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue)
        item(app, "Try the glass bar").tap()
        expectation(for: NSPredicate(format: "value CONTAINS %@", "Try the glass bar"), evaluatedWith: title(app))
        waitForExpectations(timeout: 5)
    }

    @MainActor func testAClosedChatIsThereToRead() {
        let app = launch("chat-closed")
        appears(app.staticTexts["Closed"].firstMatch, "The notice")
        shoot(app, "session-139-closed-open")
        openMore(app)
        XCTAssertTrue(app.buttons["Open again"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Rename"].firstMatch.exists || app.buttons["Close chat"].firstMatch.exists)
        app.buttons["Open again"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Closed"].firstMatch.waitForNonExistence(timeout: 5), "It stayed closed")
    }

    @MainActor func testTheChatsMenu() {
        let app = launch("chats-idle")
        openMore(app)
        var last = CGFloat.zero
        for words in ["New chat", "Your messages", "Changes", "Pull request", "Details",
                      "In-between messages", "Rename", "Copy or share", "Close chat"] {
            let item = item(app, words)
            XCTAssertTrue(item.exists, words)
            XCTAssertGreaterThan(item.frame.midY, last, words + " isn’t in its place")
            last = item.frame.midY
        }
        let close = item(app, "Close chat")
        let menu = app.collectionViews.containing(.button, identifier: "Details").firstMatch
        XCTAssertTrue(menu.exists && menu.frame.contains(close.frame) && close.isHittable, app.debugDescription)
        shoot(app, "session-138-menu")
        openDetailsMenu(app)
        last = 0
        for words in ["Tools", "Context and limits", "Workspace details"] {
            let row = item(app, words)
            XCTAssertTrue(row.isHittable, words)
            XCTAssertGreaterThan(row.frame.midY, last, words)
            last = row.frame.midY
        }
        shoot(app, "session-138-menu-details")
    }

    @MainActor func testRenamingAChat() {
        let app = launch("chats-idle")
        openMore(app)
        app.buttons["Rename"].firstMatch.tap()
        let alert = app.alerts["Rename chat"], field = alert.textFields.firstMatch
        appears(alert, "The question")
        XCTAssertEqual(field.value as? String, "Working rows")
        appears(app.keyboards.firstMatch, "The keyboard")
        shoot(app, "session-141-rename", settled: alert)
        // The old name is selected, so what is typed takes its place.
        field.typeText("Loaders")
        XCTAssertEqual(field.value as? String, "Loaders")
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7))
        XCTAssertTrue(alert.buttons["Save"].wait(for: \.isEnabled, toEqual: false, timeout: 3), "An empty name could be saved")
        field.typeText("Loaders")
        alert.buttons["Save"].tap()
        // The first touch can bring the keyboard back, and the question moves up from under it.
        if !alert.waitForNonExistence(timeout: 2) { alert.buttons["Save"].tap() }
        expectation(for: NSPredicate(format: "value CONTAINS %@", "Loaders"), evaluatedWith: title(app))
        waitForExpectations(timeout: 5)
    }

    @MainActor func testClosingAsksOnlyWhileTheAgentWorks() {
        let app = launch("chats")
        openMore(app)
        app.buttons["Close chat"].firstMatch.tap()
        let alert = app.alerts["Close this chat?"]
        appears(alert, "The question")
        XCTAssertTrue(alert.staticTexts["The agent is still working. Closing stops it. You find the chat under Closed chats."].exists)
        shoot(app, "session-142-close", settled: alert)
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
        XCTAssertEqual(title(app).value as? String, "zeros, Working rows, Working")
        openMore(app)
        app.buttons["Close chat"].firstMatch.tap()
        appears(alert, "The question")
        alert.buttons["Close"].tap()
        expectation(for: NSPredicate(format: "value CONTAINS %@", "Bottom bar"), evaluatedWith: title(app))
        waitForExpectations(timeout: 10)
    }

    @MainActor func testWorkspaceDetails() throws {
        let app = launch("workspace-details")
        openMore(app)
        openDetailsMenu(app)
        app.buttons["Workspace details"].firstMatch.tap()
        appears(app.navigationBars["Workspace"].firstMatch, "The details")
        let list = app.collectionViews.firstMatch
        for words in ["zeros", "working-rows", "main", "#1598, open"] {
            appears(list.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch, words)
        }
        try auditSheet(app, "Workspace")
        shoot(app, "session-143-workspace")
        let branch = item(app, "Branch")
        branch.tap()
        shoot(app, "session-143-branch-copied", settled: branch)
        // The rest is below the edge of the half-high sheet.
        list.swipeUp()
        for words in ["Awake", "Zeros Cloud", "You"] {
            appears(list.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch, words)
        }
        shoot(app, "session-143-workspace-below")
    }

    @MainActor func testYourMessagesAndJumpingToOne() throws {
        let app = launch("own-messages")
        openMore(app)
        app.buttons["Your messages"].firstMatch.tap()
        let last = item(app, "then open a pull request"), first = item(app, "how does the run stream loader")
        appears(last, "The last message")
        XCTAssertTrue(last.isHittable, "The list didn’t open at its end")
        try auditSheet(app, "Your messages")
        shoot(app, "session-144-your-messages", settled: last)
        // Out from under the bar, which would take the tap.
        let bar = app.navigationBars["Your messages"].firstMatch
        for _ in 0..<4 where !first.exists || first.frame.minY < bar.frame.maxY { app.collectionViews.firstMatch.swipeDown(velocity: .slow) }
        first.tap()
        XCTAssertTrue(app.navigationBars["Your messages"].firstMatch.waitForNonExistence(timeout: 5), "The list stayed open")
        // Until the chat draws its messages, it shows their ids.
        let asked = NSPredicate(format: "label CONTAINS 'how does the run stream loader work on iOS?' OR label == 'asked-0'")
        appears(app.descendants(matching: .any).matching(asked).firstMatch, "The message in the chat")
        shoot(app, "session-144-jumped")
    }

    @MainActor func testCopyOrShare() {
        let app = launch("chats-idle")
        openMore(app)
        item(app, "Copy or share").tap()
        appears(app.buttons["Copy concise transcript"].firstMatch, "The submenu")
        for words in ["Copy full transcript", "Copy link", "Share…"] { XCTAssertTrue(app.buttons[words].firstMatch.exists, words) }
        shoot(app, "session-145-copy-or-share")
        app.buttons["Copy full transcript"].firstMatch.tap()
        appears(app.staticTexts["Copied"].firstMatch, "“Copied”")
    }

    @MainActor func testMergingAsksOnceMore() {
        let app = launch("merge-question")
        let alert = app.alerts["Merge #1598 into main?"]
        appears(alert, "The question")
        XCTAssertTrue(alert.staticTexts["Use the Run stream for working rows. This can’t be undone."].exists)
        XCTAssertTrue(alert.buttons["Merge"].exists)
        shoot(app, "session-150-merge", settled: alert)
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
    }

    @MainActor func testArchivingGoesBack() {
        let app = launch("archive-question")
        let alert = app.alerts["Archive this workspace?"]
        appears(alert, "The question")
        XCTAssertTrue(alert.staticTexts["You find it again under Archived."].exists)
        shoot(app, "session-115-archive", settled: alert)
        alert.buttons["Archive"].tap()
        XCTAssertTrue(title(app).waitForNonExistence(timeout: 10), "The archived workspace’s chat stayed")
    }

    @MainActor func testClosingAChatWithALongName() {
        let app = launch("long-name")
        openMore(app)
        app.buttons["Close chat"].firstMatch.tap()
        let undo = app.buttons["Undo"].firstMatch
        appears(undo, "Undo")
        XCTAssertFalse(app.alerts.firstMatch.exists, "A resting chat closes at once")
        let words = NSPredicate(format: "label == %@", "“Snapshots on both phones and in the gallery” closed")
        XCTAssertTrue(app.descendants(matching: .any).matching(words).firstMatch.exists)
        shoot(app, "session-153-long-name", settled: undo)
        undo.tap()
        expectation(for: NSPredicate(format: "value CONTAINS %@", "Snapshots on both"), evaluatedWith: title(app))
        waitForExpectations(timeout: 5)
        XCTAssertTrue(undo.waitForNonExistence(timeout: 5))
    }
}
