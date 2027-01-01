import XCTest

/// The message field in a chat, frame by frame: `composer-NN` is the approved frame's number.
final class SessionComposerTests: SessionUploadCase {
    override func setUp() { continueAfterFailure = false }

    // MARK: Finding things

    @MainActor private func open(_ number: Int, _ arguments: String...) -> XCUIApplication {
        let app = launch("composer-\(number)", arguments)
        XCTAssertTrue(composer(app).waitForExistence(timeout: 15), "No message field")
        return app
    }

    @MainActor private func composer(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["composer"].firstMatch
    }

    @MainActor private func closed(_ app: XCUIApplication) -> XCUIElement { app.buttons["composer-field"] }
    @MainActor private func text(_ app: XCUIApplication) -> XCUIElement { app.textViews["composer-text"] }
    @MainActor private func words(_ app: XCUIApplication) -> String { text(app).value as? String ?? "" }
    @MainActor private func send(_ app: XCUIApplication) -> XCUIElement { app.buttons["composer-send"] }

    @MainActor private func tiles(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "composer-tile")
    }

    @MainActor private func tile(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        tiles(app).matching(NSPredicate(format: "label == %@", name)).firstMatch
    }

    @MainActor private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(identifier: "composer-list-row")
    }

    /// A row of an open menu, by its words alone.
    @MainActor private func item(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", words)).firstMatch
    }

    @MainActor private func waitFor(_ what: String, seconds: Double = 10, line: UInt = #line, _ happened: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !happened(), Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertTrue(happened(), what, line: line)
    }

    @MainActor private func choose(_ app: XCUIApplication, from menu: XCUIElement, _ words: String) {
        menu.tap()
        XCTAssertTrue(item(app, words).waitForExistence(timeout: 5), words)
        item(app, words).tap()
    }

    // MARK: The field

    @MainActor private func home(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-stop-cancelled", "-fixture-voice"] + arguments
        app.launchForTest()
        let group = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'group-'")).firstMatch
        XCTAssertTrue(group.waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
        return app
    }

    @MainActor private func checkTarget(_ button: XCUIElement, line: UInt = #line) {
        XCTAssertTrue(button.isShown && button.isEnabled, line: line)
        XCTAssertGreaterThanOrEqual(button.frame.width, 44, line: line)
        XCTAssertGreaterThanOrEqual(button.frame.height, 44, line: line)
    }

    @MainActor func testCompactHomeEntry() {
        let app = home()
        let entry = app.buttons["New Workspace"], mic = app.buttons["home-voice"]
        shoot(app, "field-home", settled: entry)
        checkTarget(entry)
        checkTarget(mic)
        XCTAssertLessThanOrEqual(entry.frame.maxX, mic.frame.minX)
        XCTAssertEqual(mic.frame.midX, app.frame.maxX - 16 - 9 - 18, accuracy: 1)
        let field = element(app, "home-composer").frame
        XCTAssertEqual(field.minX, 16, accuracy: 1)
        XCTAssertEqual(field.width, app.frame.width - 32, accuracy: 1)
        XCTAssertEqual(field.height, 48, accuracy: 1)
        XCTAssertEqual(app.frame.maxY - field.maxY, 24 + 44 + 10, accuracy: 1)
        press(entry)
        XCTAssertTrue(element(app, "workspace-draft").waitForExistence(timeout: 5))
    }

    @MainActor func testHomeMicrophoneStartsDictation() {
        let app = home()
        shoot(app, "field-home-new-entry", settled: element(app, "home-composer"))
        press(app.buttons["home-voice"])
        let cancel = app.buttons["dictation-cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        shoot(app, "field-home-dictating", settled: cancel)
        press(cancel)
        XCTAssertTrue(element(app, "workspace-draft").waitForExistence(timeout: 5))
    }

    @MainActor func testHomeAtLargestTextKeepsBothActions() {
        let app = home("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        checkTarget(app.buttons["New Workspace"])
        let menu = app.buttons["home-plus-menu"]
        checkTarget(menu)
        shoot(app, "field-home-largest", settled: element(app, "home-composer"))
        press(menu)
        press(item(app, "Dictate a new workspace"))
        XCTAssertTrue(app.buttons["dictation-cancel"].waitForExistence(timeout: 5))
    }

    @MainActor private func openWorkspace(_ app: XCUIApplication) {
        let workspace = app.buttons["workspace-" + Self.own]
        for _ in 0..<3 where !workspace.isShown { app.swipeUp() }
        press(workspace)
        XCTAssertTrue(title(app).waitForExistence(timeout: 20))
    }

    @MainActor private func planningChat(_ app: XCUIApplication) -> XCUIApplication {
        openWorkspace(app)
        choose("Planning session", app)
        XCTAssertTrue(closed(app).waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["copy-answer"].firstMatch.waitForExistence(timeout: 10))
        return app
    }

    @MainActor func testCompactChatEntry() {
        let app = planningChat(home())
        shoot(app, "field-closed", settled: composer(app))
        let frame = composer(app).frame
        XCTAssertEqual(frame.minX, 16, accuracy: 1)
        XCTAssertEqual(frame.width, app.frame.width - 32, accuracy: 1)
        XCTAssertEqual(frame.height, 48, accuracy: 1)
        XCTAssertEqual(app.frame.maxY - frame.maxY, 24, accuracy: 1)
        checkTarget(app.buttons["composer-add"])
        checkTarget(app.buttons["composer-dictate"])
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        type("Check the build", into: text(app))
        waitFor("Send is available") { send(app).isEnabled }
        shoot(app, "field-open", settled: composer(app))
        XCTAssertEqual(composer(app).frame.height, 87, accuracy: 1)
        XCTAssertEqual(composer(app).frame.minX, 10, accuracy: 1)
        checkTarget(app.buttons["composer-add"])
        checkTarget(app.buttons["composer-dictate"])
        checkTarget(send(app))
        putKeyboardAway(app)
        XCTAssertEqual(closed(app).value as? String, "Check the build")
        checkTarget(app.buttons["composer-dictate"])
        checkTarget(send(app))
        shoot(app, "field-draft-closed", settled: composer(app))
    }

    @MainActor func testWorkingControlsFollowTheDraft() {
        let app = planningChat(home())
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        type("Run the tests", into: text(app))
        press(send(app))
        XCTAssertTrue(message(app, "Run the tests").waitForExistence(timeout: 10))
        let stop = app.buttons["stop"], mic = app.buttons["composer-dictate"]
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        if closed(app).exists { closed(app).tap() }
        waitFor("Empty field while working") { text(app).exists && words(app).isEmpty && mic.exists }
        shoot(app, "field-working-empty", settled: composer(app))
        checkTarget(mic)
        checkTarget(stop)
        XCTAssertFalse(send(app).exists)
        XCTAssertEqual(composer(app).frame.height, 87, accuracy: 1)

        type("a", into: text(app))
        waitFor("The first letter replaces Dictate with Send") { !mic.exists && send(app).isShown }
        XCTAssertEqual(words(app).count, 1)
        shoot(app, "field-working-typing", settled: composer(app))
        checkTarget(stop)
        checkTarget(send(app))
        XCTAssertLessThanOrEqual(stop.frame.maxX, send(app).frame.minX)
        XCTAssertEqual(composer(app).frame.height, 87, accuracy: 1)

        text(app).typeText(XCUIKeyboardKey.delete.rawValue)
        waitFor("Clearing brings Dictate back") { mic.isShown && !send(app).exists }
        checkTarget(stop)
        XCTAssertTrue(words(app).isEmpty)
        shoot(app, "field-working-cleared", settled: composer(app))
        type("Check the build too", into: text(app))
        press(send(app))
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5))
        press(stop)
        XCTAssertTrue(words(app, "Stopped by you").waitForExistence(timeout: 5))
    }

    @MainActor func testWorkingFieldWithOnlyAChatAttachment() {
        let app = planningChat(home("-fixture-upload-after-next"))
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        // “next” lets this fixture finish uploads before the tile is photographed.
        type("Run the tests next", into: text(app))
        press(send(app))
        let stop = app.buttons["stop"]
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        if text(app).exists { putKeyboardAway(app) }
        waitFor("The empty field has closed") { closed(app).exists && !app.showsKeyboard }
        waitUntilStill(composer(app))
        XCTAssertEqual(composer(app).frame.height, 48, accuracy: 1)
        checkTarget(stop)
        checkTarget(app.buttons["composer-dictate"])
        XCTAssertFalse(send(app).exists)
        shoot(app, "field-working-closed", settled: composer(app))

        press(app.buttons["composer-add"])
        press(app.buttons["Another chat"])
        press(app.buttons["chat-chat-6"].firstMatch)
        press(app.buttons["chats-done"])
        waitFor("Only the chat is attached") {
            tiles(app).count == 1 && tiles(app).firstMatch.value as? String == "Chat"
                && text(app).exists && words(app).isEmpty && send(app).isShown && send(app).isEnabled
        }
        checkTarget(stop)
        checkTarget(send(app))
        XCTAssertFalse(app.buttons["composer-dictate"].exists)
        shoot(app, "field-working-valid-tile", settled: composer(app))
        press(send(app))
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 10))
    }

    @MainActor func testClosedFieldWhileReadingEarlierMessages() {
        let app = home()
        openWorkspace(app)
        choose("Long session", app)
        XCTAssertTrue(words(app, "Notebook entry 503").waitForExistence(timeout: 15))
        let jump = app.buttons["jump-latest"]
        for _ in 0..<3 where !jump.exists { app.swipeDown() }
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        XCTAssertTrue(closed(app).exists)
        shoot(app, "field-reading-earlier", settled: jump)
        press(jump)
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
    }

    @MainActor func testClosedFieldWithDraftAndMergedChanges() {
        for (scenario, label, name) in [("draft", "Draft", "field-draft-changes"), ("later", "Merged", "field-merged")] {
            let app = home("-fixture-pull", scenario)
            openWorkspace(app)
            let status = app.buttons.matching(NSPredicate(
                format: "identifier == 'session-pull-request' AND label BEGINSWITH %@", label)).firstMatch
            XCTAssertTrue(status.waitForExistence(timeout: 15))
            XCTAssertTrue(closed(app).waitForExistence(timeout: 5))
            waitUntilStill(status)
            shoot(app, name, settled: composer(app))
            app.terminate()
        }
    }

    @MainActor func testClosedFieldWithBackgroundWork() {
        let app = launch("background-agents-40")
        let row = app.buttons["background-head"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(closed(app).waitForExistence(timeout: 5))
        waitUntilStill(row)
        shoot(app, "field-background", settled: composer(app))
        row.tap()
        XCTAssertTrue(app.buttons["background-agent-mac"].waitForExistence(timeout: 5))
        XCTAssertTrue(closed(app).isHittable)
    }

    @MainActor func testChatFieldAtLargestText() {
        let app = planningChat(home("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"))
        shoot(app, "field-chat-largest-closed", settled: composer(app))
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        type("Check the build", into: text(app))
        waitFor("Ready to send") { send(app).isShown && send(app).isEnabled }
        shoot(app, "field-chat-largest-open", settled: composer(app))
        checkTarget(app.buttons["composer-dictate"])
        checkTarget(send(app))
    }

    @MainActor private func putKeyboardAway(_ app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
        waitFor("the field is one line again") { closed(app).exists && !app.showsKeyboard }
    }

    @MainActor func testTheFieldOpensAndClosesAgain() {
        let app = open(1)
        XCTAssertTrue(closed(app).waitForExistence(timeout: 5))
        XCTAssertEqual(closed(app).frame.height, 48, accuracy: 1)
        // VoiceOver looks for the words only where the whole field says it is.
        XCTAssertEqual(composer(app).frame.minX, 16, accuracy: 1)
        XCTAssertEqual(composer(app).frame.width, app.frame.width - 32, accuracy: 1)
        XCTAssertEqual(composer(app).frame.height, 48, accuracy: 1)
        XCTAssertTrue(closed(app).isHittable)
        XCTAssertEqual(app.buttons["composer-add"].frame.midX, 16 + 6 + 18, accuracy: 1)
        XCTAssertFalse(send(app).exists)
        shoot(app, "composer-01-at-rest")

        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        shoot(app, "composer-02-open", settled: composer(app))
        XCTAssertEqual(app.buttons["composer-add"].frame.midX, 10 + 8 + 18, accuracy: 1)
        XCTAssertFalse(send(app).isEnabled)
        XCTAssertTrue(app.buttons["model-menu"].exists)

        text(app).typeText("use the run stream")
        waitFor("Send is on") { send(app).isEnabled }
        shoot(app, "composer-03-typing", settled: composer(app))
        putKeyboardAway(app)
        XCTAssertEqual(closed(app).value as? String, "use the run stream")
        XCTAssertTrue(send(app).isEnabled)
        checkTarget(app.buttons["composer-dictate"])
        shoot(app, "composer-07-a-draft", settled: composer(app))
    }

    @MainActor func testAMessageLeavesTheField() {
        let app = open(1)
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        text(app).typeText("match the timing")
        waitFor("Send is on") { send(app).isEnabled }
        send(app).tap()
        waitFor("the field is empty") {
            guard words(app).isEmpty else { return false }
            return app.buttons["stop"].exists ? !send(app).exists : send(app).exists && !send(app).isEnabled
        }
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'match the timing'")).firstMatch
            .waitForExistence(timeout: 10), "The message stands in the chat")
        shoot(app, "composer-02-sent", settled: composer(app))
    }

    @MainActor func testTheFieldsOwnFrames() {
        for (number, name) in [(4, "six-lines"), (6, "a-new-chat"), (7, "a-draft"), (8, "the-agent-works"),
                               (9, "writing-while-it-works"), (12, "words-selected"), (22, "a-quote"), (23, "a-comment"),
                               (30, "a-long-text")] {
            let app = open(number)
            // A tap on the selected words brings Apple's menu.
            if number == 12 {
                text(app).coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 230, dy: 12)).tap()
                _ = app.menuItems.firstMatch.waitForExistence(timeout: 3)
            }
            shoot(app, String(format: "composer-%02d-%@", number, name), settled: composer(app))
            switch number {
            case 4: XCTAssertEqual(text(app).frame.height, 144, accuracy: 1)
            case 6: XCTAssertTrue(app.buttons["model-menu"].exists)
            case 7: XCTAssertTrue(closed(app).exists && send(app).isEnabled)
            case 8:
                XCTAssertTrue(app.buttons["stop"].exists && app.buttons["composer-dictate"].exists)
                XCTAssertFalse(send(app).exists)
                XCTAssertEqual(composer(app).frame.height, 48, accuracy: 1)
            case 9:
                XCTAssertTrue(app.buttons["stop"].exists && send(app).isEnabled)
                XCTAssertFalse(app.buttons["composer-dictate"].exists)
            case 22: XCTAssertTrue(tile(app, "“I would switch them too”").exists)
            case 23: XCTAssertTrue(tile(app, "Maya: use the shared timing").exists)
            case 30: XCTAssertTrue(tile(app, "Pasted text").exists)
            default: break
            }
        }
    }

    @MainActor func testTheWholeHeight() {
        let app = open(5)
        XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10))
        let size = app.buttons["composer-size"], editor = text(app)
        XCTAssertTrue(size.waitForExistence(timeout: 5))
        waitFor("The long draft opens with the keyboard") {
            editor.isShown && editor.value(forKey: "hasKeyboardFocus") as? Bool == true && app.showsKeyboard
        }
        waitUntilStill(composer(app))
        let draft = words(app)
        XCTAssertTrue(draft.hasPrefix("Go through every place"))
        XCTAssertTrue(draft.hasSuffix("the sheet with the steps"))
        XCTAssertEqual(editor.frame.height, 144, accuracy: 1)
        let small = composer(app).frame
        size.tap()
        waitFor("the field is as high as the chat") { composer(app).frame.height > small.height + 80 }
        shoot(app, "composer-05-whole-height", settled: composer(app))
        // Right under the title: 4 to the field, and 12 to its words.
        XCTAssertEqual(text(app).frame.minY, app.navigationBars.firstMatch.frame.maxY + 16, accuracy: 3)
        XCTAssertEqual(composer(app).frame.maxY, small.maxY, accuracy: 1)
        // It stays there while you write, also with the list of "@" above it.
        let full = composer(app).frame
        app.typeText(" and ")
        waitFor("the added words reach the end of the draft") { words(app) == draft + " and " }
        XCTAssertEqual(composer(app).frame, full)
        app.typeText("@act")
        XCTAssertTrue(app.descendants(matching: .any)["composer-list"].firstMatch.waitForExistence(timeout: 10))
        waitFor("the list and the field share the room") { composer(app).frame.minY > full.minY + 40 }
        shoot(app, "composer-05-whole-height-with-a-list", settled: composer(app))
        XCTAssertEqual(composer(app).frame.maxY, full.maxY, accuracy: 1)
        for _ in 0..<9 { app.typeText(XCUIKeyboardKey.delete.rawValue) }
        waitFor("the field has the whole room again") { abs(composer(app).frame.minY - full.minY) < 1 }
        waitFor("deleting the added words restores the draft") { words(app) == draft }
        size.tap()
        waitFor("and six lines again") { abs(composer(app).frame.height - small.height) < 1 }
    }

    @MainActor func testTheLargestText() {
        for (size, name) in [("M", "large-text"), ("XXXL", "largest-text")] {
            let app = open(14, "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibility" + size)
            XCTAssertTrue(text(app).waitForExistence(timeout: 5))
            shoot(app, "composer-14-" + name, settled: composer(app))
            XCTAssertGreaterThan(text(app).frame.height, 60, "The words grow")
            XCTAssertTrue(send(app).isHittable)
            XCTAssertLessThanOrEqual(composer(app).frame.height, app.frame.height / 2)
        }
    }

    @MainActor func testChangingAWaitingMessage() {
        let app = open(11)
        XCTAssertTrue(app.staticTexts["Editing queued message"].waitForExistence(timeout: 5))
        XCTAssertEqual(words(app), "then open a pull request as a draft")
        XCTAssertTrue(tile(app, "Screenshot").exists)
        XCTAssertEqual(send(app).label, "Save the change")
        XCTAssertFalse(app.buttons["composer-dictate"].exists)
        shoot(app, "composer-11-changing", settled: composer(app))
        app.buttons["composer-stop-editing"].tap()
        waitFor("the field is empty again") { tiles(app).count == 0 }
    }

    // MARK: What is attached

    @MainActor func testTilesInTheField() {
        for (number, name, sends) in [
            (34, "one-picture", true), (35, "pictures-and-files", true), (36, "more-than-fit", true),
            (38, "a-video", true), (39, "uploading", true), (40, "a-big-file", true), (43, "only-a-picture", true),
            (44, "too-large", true), (45, "not-allowed", true), (46, "couldnt-upload", false), (47, "not-found", true),
            (48, "offline", true), (49, "asleep", true), (50, "too-many", true),
        ] {
            let app = open(number)
            XCTAssertTrue(tiles(app).firstMatch.waitForExistence(timeout: 10), name)
            // The frame shows the video's menu, or why the zip can't go.
            if number == 38 { tile(app, "Loader").press(forDuration: 1.2) }
            if number == 45 { tile(app, "old-assets").tap() }
            shoot(app, String(format: "composer-%02d-%@", number, name), settled: composer(app))
            if number == 38 {
                XCTAssertTrue(item(app, "Use as pictures").exists)
                continue
            }
            XCTAssertEqual(send(app).isEnabled, sends, name)
            XCTAssertLessThanOrEqual(composer(app).frame.maxX, app.frame.width - 9, name)
        }
    }

    @MainActor func testRejectedTileAloneKeepsDictationWhileWorking() {
        let app = open(51)
        let mic = app.buttons["composer-dictate"], stop = app.buttons["stop"]
        XCTAssertTrue(tiles(app).firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        shoot(app, "composer-51-without-the-faulty-one", settled: composer(app))
        XCTAssertLessThanOrEqual(composer(app).frame.maxX, app.frame.width - 9)
        checkTarget(mic)
        checkTarget(stop)
        XCTAssertFalse(send(app).exists)

        type("a", into: text(app))
        waitFor("Words can be sent without the rejected file") { !mic.exists && send(app).isShown && send(app).isEnabled }
        text(app).typeText(XCUIKeyboardKey.delete.rawValue)
        waitFor("Dictate returns with the rejected tile still present") { mic.isShown && !send(app).exists }
        XCTAssertTrue(tiles(app).firstMatch.exists)
        checkTarget(stop)
    }

    @MainActor func testSendWaitsForAnUpload() {
        let app = sendWithHeldFile(), card = app.buttons["queue-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.hasPrefix("Check this"), card.label)
        XCTAssertFalse(card.label.contains("queued message"), card.label)
        XCTAssertTrue(card.label.contains("Waiting for your files"), card.label)
        goes(app, "composer-tile")
        if closed(app).exists { press(closed(app)) }
        waitFor("the field is empty") { words(app).isEmpty }
        type("n", into: text(app))
        waitFor("Send is ready for another message") { send(app).label == "Send" && send(app).isEnabled }
        let sent = message(app, "Check this")
        XCTAssertTrue(card.exists)
        XCTAssertFalse(sent.exists)
        shoot(app, "composer-10-send-waits", settled: composer(app))

        // The fixture releases the file when the next draft reads “next”.
        type("ext", into: text(app))
        XCTAssertTrue(sent.waitForExistence(timeout: 20))
        goes(app, "queue-card")
        XCTAssertEqual(words(app), "next")
    }

    @MainActor func testTakingOneAwayAndBack() {
        let app = open(42)
        XCTAssertTrue(app.buttons["Remove Screenshot"].waitForExistence(timeout: 10))
        let before = tiles(app).count
        app.buttons["Remove Screenshot"].tap()
        waitFor("it is gone") { tiles(app).count == before - 1 }
        let undo = app.buttons["Undo"].firstMatch
        XCTAssertTrue(undo.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Removed"].exists)
        shoot(app, "composer-42-taken-away")
        undo.tap()
        waitFor("it is back") { tiles(app).count == before && tile(app, "Screenshot").exists }
        shoot(app, "composer-42-back")
    }

    @MainActor func testAPictureOpens() {
        let app = open(41)
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        tile(app, "Screenshot").coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)).tap()
        // Not whether the field can be touched: asked while the viewer comes over it, XCTest fails the test.
        waitFor("Apple's viewer covers the chat", seconds: 20) { app.showsTheViewer }
        app.waitForTheViewersPicture()
        XCTAssertNotNil(app.closeOfTheViewer())
        shoot(app, "composer-41-a-picture-opened")
    }

    // MARK: Adding something

    @MainActor func testQueueKeepsSelectedPhotosAndThePickerOpen() throws {
        let app = planningChat(home())
        for message in ["Run tests", "Read results"] {
            if closed(app).exists { press(closed(app)) }
            type(message, into: text(app))
            press(send(app))
            XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        }
        let queue = app.buttons["queue-card"], panel = app.buttons["photos-close"]
        XCTAssertTrue(queue.waitForExistence(timeout: 5))
        choose(app, from: app.buttons["composer-add"], "Photos")
        XCTAssertTrue(panel.waitForExistence(timeout: 10))
        if app.buttons["OK"].waitForExistence(timeout: 4) { app.buttons["OK"].tap() }
        var pictures: [CGRect] = []
        waitFor("the pictures are there", seconds: 20) {
            let top = composer(app).frame.maxY
            pictures = images(app).filter { $0.minY > top && (60...200).contains($0.width) }
            return pictures.count > 2
        }
        let picture = try XCTUnwrap(pictures.dropFirst().first)
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: picture.midX, dy: picture.midY)).tap()
        waitFor("the selected photo is attached") { tiles(app).count == 1 }
        press(queue)
        XCTAssertTrue(row(app, "Read results").waitForExistence(timeout: 5))
        XCTAssertTrue(panel.isHittable)
        XCTAssertEqual(tiles(app).count, 1)
        shoot(app, "dock-queue-photos", settled: queue)
        press(queue)
        XCTAssertTrue(row(app, "Read results").waitForNonExistence(timeout: 5))
        press(panel)
        XCTAssertTrue(panel.waitForNonExistence(timeout: 5))
        XCTAssertEqual(tiles(app).count, 1)
    }

    @MainActor func testTheAddMenuAndThePhotos() throws {
        let app = open(1)
        press(app.buttons["composer-add"])
        let photos = item(app, "Photos")
        XCTAssertTrue(photos.waitForExistence(timeout: 5))
        for row in ["Files", "Another chat", "File from the repository", "Pull request", "Commands and skills"] {
            XCTAssertTrue(item(app, row).exists, row)
        }
        shoot(app, "composer-15-add-menu", settled: photos)
        waitUntilStill(photos)
        press(photos)
        XCTAssertTrue(item(app, "Commands and skills").waitForNonExistence(timeout: 10), "The Add menu stayed open")
        let pictures = try XCTUnwrap(pickerPhotos(app, below: composer(app)), "The photo grid didn't settle")
        shoot(app, "composer-16-photos", settled: composer(app))
        // The × stands in the panel's corner, also once the pictures are there.
        let close = app.buttons["photos-close"].frame
        XCTAssertEqual(close.minY, composer(app).frame.maxY + 8 + 14, accuracy: 2)
        XCTAssertGreaterThan(close.minX, 14)

        // Dragged up into the chat.
        dragPhoto(pictures[1], in: app, to: 300)
        waitFor("the picture became a tile") { tiles(app).count == 1 }
        shoot(app, "composer-26-dropped", settled: composer(app))
        // Tapped: they come in the order of the taps.
        let origin = app.coordinate(withNormalizedOffset: .zero)
        for index in [2, 3] {
            origin.withOffset(CGVector(dx: pictures[index].midX, dy: pictures[index].midY)).tap()
            waitFor("photo \(index) became a tile") { tiles(app).count == index }
        }
        shoot(app, "composer-17-several-photos", settled: composer(app))
        app.buttons["photos-close"].tap()
        waitFor("the panel is closed") { !app.buttons["photos-close"].exists }
        XCTAssertEqual(tiles(app).count, 3)
    }

    @MainActor func testFilesAndAnotherChat() {
        let app = open(1)
        choose(app, from: app.buttons["composer-add"], "Another chat")
        let chat = app.buttons["chat-bottom-bar"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10))
        shoot(app, "composer-21-another-chat")
        chat.tap()
        app.buttons["chats-done"].tap()
        waitFor("the chat is a tile") { tile(app, "Bottom bar").exists }
        shoot(app, "composer-21-added", settled: composer(app))
        choose(app, from: app.buttons["composer-add"], "Files")
        waitFor("Apple's files are open") { app.navigationBars.buttons["Cancel"].exists || app.buttons["Cancel"].exists }
        shoot(app, "composer-20-files")
    }

    // MARK: Pills

    @MainActor private func writableChat(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-voice"] + arguments
        if !arguments.contains("-fixture-commands") && !arguments.contains("-fixture-skills-retry") {
            app.launchArguments.append("-fixture-pill-open")
        }
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        XCTAssertTrue(composer(app).waitForExistence(timeout: 15))
        if closed(app).exists { press(closed(app)) }
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        return app
    }

    @MainActor func testInlineCommandSuggestions() {
        let app = writableChat("-fixture-commands")
        type("/co", into: text(app))
        waitFor("advertised and built-in commands") { rows(app).count == 4 }
        let compact = rows(app).element(boundBy: 3)
        shoot(app, "composer-inline-commands", settled: compact)
        XCTAssertTrue(compact.isSelected)
        XCTAssertTrue(compact.label.hasPrefix("/compact") && compact.label.contains("Make room in a long chat"))
        XCTAssertFalse(app.buttons["composer-list-tab-All"].exists)
        let all = rows(app).allElementsBoundByIndex
        XCTAssertTrue(all[0].label.hasPrefix("/pr-comments"))
        XCTAssertTrue(all[1].label.contains("What this chat has used"))
        let visible = all.filter(\.isHittable)
        XCTAssertEqual(visible.count, 3)
        for (row, name) in zip(visible, ["/cost", "/context", "/compact"]) {
            XCTAssertTrue(row.label.hasPrefix(name))
            XCTAssertEqual(row.frame.height, 44, accuracy: 0.5)
        }
        press(compact)
        waitFor("compact waits for Send") { rows(app).count == 0 && words(app).contains("compact") }
        XCTAssertTrue(send(app).isEnabled)
    }

    @MainActor func testAdvertisedCommandsAndExplicitSend() {
        let app = writableChat("-fixture-commands")
        type("/co", into: text(app))
        waitFor("advertised command") { rows(app).count == 4 }
        let cost = rows(app).element(boundBy: 1)
        XCTAssertTrue(cost.label.hasPrefix("/cost"))
        // Verify both directions on a list with multiple matches before choosing by touch.
        let context = rows(app).element(boundBy: 2), compact = rows(app).element(boundBy: 3)
        XCTAssertTrue(context.label.hasPrefix("/context") && compact.label.hasPrefix("/compact"))
        waitFor("compact is highlighted") { compact.isSelected && !context.isSelected }
        waitUntilStill(compact)
        for _ in 0..<5 where compact.isSelected {
            app.typeKey(.upArrow, modifierFlags: [])
            _ = eventually(1) { context.isSelected }
        }
        XCTAssertTrue(context.isSelected && !compact.isSelected)
        app.typeKey(.downArrow, modifierFlags: [])
        waitFor("Down returns to compact") { compact.isSelected && !context.isSelected }
        press(cost)
        waitFor("cost pill") { words(app) == "/cost " && rows(app).count == 0 }
        // SessionScreenTests dispatches plain Return through the key window for this same sequence.
        let row = rows(app).firstMatch
        let sent = message(app, "/cost")
        var draft = "/cost "
        for command in ["/compact", "/fast", "/compact"] {
            type(command, into: text(app))
            waitFor("the fully typed command is selected") {
                rows(app).count == 1 && row.label.hasPrefix(command) && row.isSelected && row.isShown
            }
            waitUntilStill(row)
            XCTAssertEqual(words(app), draft + command)
            XCTAssertTrue(text(app).value(forKey: "hasKeyboardFocus") as? Bool == true)
            press(row)
            draft += command + " "
            waitFor("the choice stays in the draft") { words(app) == draft && rows(app).count == 0 }
            XCTAssertFalse(sent.exists, "Choosing a command must not send the draft")
        }
        XCTAssertEqual(words(app), "/cost /compact /fast /compact ")
        XCTAssertTrue(send(app).isEnabled)
        shoot(app, "composer-provider-commands", settled: composer(app))
        XCTAssertFalse(sent.exists)
    }

    @MainActor func testSendAdvertisedProviderCommand() {
        let app = writableChat("-fixture-commands")
        type("/fast", into: text(app))
        let row = rows(app).firstMatch
        waitFor("advertised command") { rows(app).count == 1 && row.label.hasPrefix("/fast") }
        press(row)
        waitFor("fast waits for Send") { rows(app).count == 0 && words(app) == "/fast " && send(app).isEnabled }
        let sent = message(app, "/fast")
        XCTAssertFalse(sent.exists)
        press(send(app))
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        shoot(app, "composer-provider-sent", settled: sent)
    }

    @MainActor func testToolsAdoptionDropsPreviousCommands() {
        let app = writableChat("-fixture-commands")
        type("/co", into: text(app))
        waitFor("fresh commands during the skills request") { rows(app).count == 4 }
        let cost = rows(app).element(boundBy: 1)
        XCTAssertTrue(cost.label.hasPrefix("/cost"))
        press(cost)
        waitFor("cost inserted") { words(app) == "/cost " && rows(app).count == 0 }
        waitFor("the composer owns the keyboard") {
            text(app).isShown && text(app).value(forKey: "hasKeyboardFocus") as? Bool == true && app.showsKeyboard
        }

        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        press(app.buttons["Tools"].firstMatch)
        let bar = app.navigationBars["Tools"], close = bar.buttons["Close"].firstMatch
        let empty = self.words(app, "No tools yet. Add them in Zeros on your Mac.")
        waitFor("Tools is in reach without the keyboard") {
            !app.showsKeyboard && close.isShown && close.isEnabled && empty.isShown
        }
        shoot(app, "composer-tools-from-keyboard", settled: close)
        press(close)
        XCTAssertTrue(bar.waitForNonExistence(timeout: 5))
        waitFor("the draft stays closed until tapped") {
            closed(app).isShown && closed(app).value as? String == "/cost " && !app.showsKeyboard
        }
        press(closed(app))
        type("/co", into: text(app))
        waitFor("the caret stayed after the cost pill and its space") { words(app) == "/cost /co" }
        waitFor("only built-ins for the newly adopted run") { rows(app).count == 3 }
        let names = rows(app).allElementsBoundByIndex.map(\.label)
        XCTAssertTrue(names[0].hasPrefix("/pr-comments"))
        XCTAssertTrue(names[1].hasPrefix("/context"))
        XCTAssertTrue(names[2].hasPrefix("/compact"))
        shoot(app, "composer-after-tools-adoption", settled: rows(app).element(boundBy: 2))
    }

    @MainActor func testSkillsRetryBesideCommands() {
        let app = writableChat("-fixture-skills-retry")
        type("/rev", into: text(app))
        let retry = app.buttons["composer-list-retry"]
        waitFor("skills failed but commands remain") { retry.exists && rows(app).count == 2 }
        XCTAssertTrue(rows(app).element(boundBy: 1).isSelected)
        XCTAssertTrue(element(app, "composer-list-line").label.contains("Couldn’t load skills"))
        shoot(app, "composer-skills-retry", settled: retry)
        press(retry)
        waitFor("skill joins commands") { !retry.exists && rows(app).count == 3 }
        XCTAssertTrue(rows(app).element(boundBy: 1).label.hasPrefix("review-timing"))
        XCTAssertTrue(rows(app).element(boundBy: 2).isSelected)
    }

    @MainActor func testLongPullTitleKeepsStateAtLargestSize() {
        let app = writableChat("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        type("#43", into: text(app))
        let row = rows(app).firstMatch
        waitFor("merged pull request") { row.exists && row.label.hasSuffix("Merged") }
        XCTAssertTrue(row.label.contains("at the end of the title"))
        shoot(app, "composer-large-merged", settled: row)
        press(row)
        waitFor("selected by number") { words(app) == "#43 " }
    }

    @MainActor func testDictationNearStartOfLongDraft() {
        let app = writableChat()
        let suffix = String(repeating: "keep these words ", count: 22) + "at the end"
        let field = text(app), size = app.buttons["composer-size"]
        type(suffix, into: field)
        waitFor("the draft overflows") { words(app) == suffix && size.isShown }
        waitUntilStill(field)
        let small = field.frame.height
        press(size)
        waitFor("the whole draft is open") { field.frame.height > small + 80 }
        waitUntilStill(field)
        // Verify the insertion point with an edit before returning to the scrolling field.
        field.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 4, dy: 12)).tap()
        type("1", into: field)
        waitFor("the caret was before the first word") { words(app) == "1" + suffix }
        type(XCUIKeyboardKey.delete.rawValue, into: field)
        waitFor("the draft is restored") { words(app) == suffix }
        press(size)
        waitFor("the draft is compact again") { abs(field.frame.height - small) < 1 && words(app) == suffix }
        waitUntilStill(composer(app))
        press(app.buttons["composer-dictate"])
        let said = app.staticTexts["dictation-words"]
        let speech = "Yes, switch them, and make the timing match the desktop "
        waitFor("speech comes before the draft") { said.exists && said.label == speech + suffix }
        shoot(app, "composer-speaking-at-start", settled: composer(app))
        XCTAssertGreaterThanOrEqual(said.frame.minY, composer(app).frame.minY)
        // Leave at least three lines for the spoken phrase above the controls, with the old ending below the fold.
        XCTAssertLessThan(said.frame.minY + small / 2, app.buttons["dictation-cancel"].frame.minY)
        XCTAssertGreaterThan(said.frame.maxY, composer(app).frame.maxY)
        press(app.buttons["dictation-cancel"])
        waitFor("original draft unchanged") { closed(app).exists && closed(app).value as? String == suffix }
    }

    @MainActor func testDictationBeforeLongTextAtLargestSize() {
        let app = writableChat("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        let suffix = String(repeating: "keep this line ", count: 10) + "at the end"
        type(suffix, into: text(app))
        app.typeKey(.upArrow, modifierFlags: .command)
        app.typeKey(.upArrow, modifierFlags: .command)
        press(app.buttons["composer-dictate"])
        let said = app.staticTexts["dictation-words"]
        let speech = "Yes, switch them, and make the timing match the desktop "
        waitFor("all words and the original ending") { said.exists && said.label == speech + suffix }
        shoot(app, "composer-large-speaking-at-start", settled: composer(app))
        XCTAssertGreaterThan(said.frame.maxY, composer(app).frame.maxY)
        press(app.buttons["dictation-done"])
        waitFor("finish inserts before the old words") {
            (closed(app).exists ? closed(app).value as? String : words(app)) == speech + suffix
        }
    }

    @MainActor func testInlineDictationKeepsTheDraft() {
        let app = writableChat()
        type("please", into: text(app))
        let mic = app.buttons["composer-dictate"]
        let said = app.staticTexts["dictation-words"]
        let cancel = app.buttons["dictation-cancel"], done = app.buttons["dictation-done"]
        press(mic)
        waitFor("live draft") { said.exists && said.label.contains("please yes, switch") }
        shoot(app, "composer-inline-speaking")
        let field = composer(app)
        XCTAssertTrue(field.exists)
        for child in [said, cancel, done, app.staticTexts["dictation-time"]] {
            XCTAssertTrue(field.descendants(matching: .any)[child.identifier].firstMatch.exists)
        }
        XCTAssertLessThan(said.frame.maxY, cancel.frame.minY)
        for button in [cancel, done] {
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
            XCTAssertGreaterThanOrEqual(button.frame.width, 44)
            XCTAssertTrue(button.isHittable)
        }
        press(cancel)
        waitFor("only typed words remain") { closed(app).exists && closed(app).value as? String == "please" }
        press(closed(app))
        press(mic)
        waitFor("the last words arrive") { said.exists && said.label.hasSuffix("match the desktop") }
        let draft = said.label
        shoot(app, "composer-inline-last-words", settled: field)
        press(done)
        waitFor("the tick keeps the words without sending") {
            (closed(app).exists ? closed(app).value as? String : words(app)) == draft && send(app).isEnabled
        }
        shoot(app, "composer-inline-kept", settled: field)
    }

    @MainActor func testKeyboardChoosesInlineCommand() {
        let app = writableChat()
        type("/co", into: text(app))
        waitFor("command matches") { rows(app).count == 3 }
        let context = rows(app).element(boundBy: 1)
        XCTAssertTrue(context.label.hasPrefix("/context"))
        for _ in 0..<5 where !context.isSelected {
            app.typeKey(.upArrow, modifierFlags: [])
            _ = eventually(1) { context.isSelected }
        }
        XCTAssertTrue(context.isSelected)
        shoot(app, "composer-inline-keyboard", settled: context)
        app.typeKey(.tab, modifierFlags: [])
        waitFor("Tab inserts the highlighted command") { rows(app).count == 0 && words(app) == "/context " }
    }

    @MainActor func testInlineFilesPullsAndSkills() {
        let app = writableChat()
        let row = rows(app).firstMatch
        type("change @ReviewTiming", into: text(app))
        waitFor("file and folder") { row.exists && row.label.hasPrefix("ReviewTiming.swift") && row.label.contains("App/Design") }
        shoot(app, "composer-inline-file", settled: row)
        XCTAssertEqual(row.frame.height, 44, accuracy: 0.5)
        press(row)
        waitFor("file pill") { words(app) == "change ReviewTiming.swift " }
        type("for #42", into: text(app))
        waitFor("title and state") { row.exists && row.label.hasPrefix("#42 Review timing") && row.label.hasSuffix("Draft") }
        shoot(app, "composer-inline-pull", settled: row)
        XCTAssertEqual(row.frame.height, 44, accuracy: 0.5)
        press(row)
        waitFor("pull request pill") { words(app) == "change ReviewTiming.swift for #42 " }
        type("with /rev", into: text(app))
        waitFor("commands and skills together") { rows(app).count == 3 }
        let skill = rows(app).element(boundBy: 1)
        XCTAssertTrue(skill.label.hasPrefix("review-timing"))
        XCTAssertTrue(rows(app).element(boundBy: 2).label.hasPrefix("/review"))
        shoot(app, "composer-inline-skill", settled: skill)
        press(skill)
        waitFor("all three pills") { words(app) == "change ReviewTiming.swift for #42 with review-timing " }
        press(app.buttons["composer-dictate"])
        let said = app.staticTexts["dictation-words"]
        waitFor("pills in spoken text") { said.exists && said.label.contains("ReviewTiming.swift for #42 with review-timing yes") }
        press(app.buttons["dictation-cancel"])
        waitFor("pills survive cancelling") { closed(app).exists && closed(app).value as? String == "change ReviewTiming.swift for #42 with review-timing " }
    }

    @MainActor func testInlineAtLargestTextSize() {
        let app = writableChat("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        type("/co", into: text(app))
        waitFor("command matches") { rows(app).count == 3 }
        let compact = rows(app).element(boundBy: 2)
        shoot(app, "composer-inline-large-list", settled: compact)
        let list = element(app, "composer-list")
        for row in rows(app).allElementsBoundByIndex {
            XCTAssertGreaterThanOrEqual(row.frame.minY, list.frame.minY)
            XCTAssertLessThanOrEqual(row.frame.maxY, list.frame.maxY)
            XCTAssertTrue(row.isHittable)
        }
        XCTAssertGreaterThan(compact.frame.height, 44)
        XCTAssertTrue(compact.label.contains("Make room in a long chat"))
        press(compact)
        waitFor("compact pill") { words(app).contains("/compact") }
        press(app.buttons["composer-dictate"])
        let said = app.staticTexts["dictation-words"]
        waitFor("full transcript") { said.exists && said.label.hasSuffix("match the desktop") }
        shoot(app, "composer-inline-large-speech", settled: composer(app))
        XCTAssertTrue(said.label.hasPrefix("/compact"))
        XCTAssertLessThanOrEqual(said.frame.maxY, app.buttons["dictation-cancel"].frame.minY)
        XCTAssertTrue(app.buttons["dictation-done"].isHittable)
        press(app.buttons["dictation-cancel"])
        XCTAssertTrue(closed(app).waitForExistence(timeout: 5))
    }

    @MainActor func testFilesCommandsAndPullRequestsByTyping() {
        let app = open(1)
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        text(app).typeText("change @puz")
        waitFor("the files are listed") { rows(app).count == 4 }
        shoot(app, "composer-52-files", settled: rows(app).firstMatch)
        // The keyboard may still come up between the two questions.
        waitFor("the list stands on the field") {
            rows(app).element(boundBy: 3).frame.maxY <= composer(app).frame.minY
        }
        rows(app).element(boundBy: 3).tap()
        waitFor("the list is closed") { rows(app).count == 0 }
        text(app).typeText("like #16")
        waitFor("the pull requests are listed") { rows(app).count == 3 }
        shoot(app, "composer-59-pull-requests", settled: rows(app).firstMatch)
        rows(app).element(boundBy: 2).tap()
        waitFor("the list is closed") { rows(app).count == 0 }
        text(app).typeText("then /zer")
        waitFor("the skills are listed") { rows(app).count == 2 }
        shoot(app, "composer-58-skills", settled: rows(app).firstMatch)
        rows(app).element(boundBy: 1).tap()
        waitFor("three pills") { words(app).contains("#1611") && words(app).contains("zeros-ui") }
        shoot(app, "composer-60-pills", settled: composer(app))
    }

    @MainActor func testPillsInTheField() {
        for (number, name) in [(56, "a-folder"), (60, "all-pills"), (61, "a-pill-selected"), (63, "a-long-name"),
                               (64, "copying")] {
            let app = open(number)
            XCTAssertTrue(text(app).waitForExistence(timeout: 5))
            shoot(app, String(format: "composer-%02d-%@", number, name), settled: composer(app))
        }
        let app = open(62)
        text(app).coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 150, dy: 12)).press(forDuration: 1.2)
        XCTAssertTrue(item(app, "Copy path").waitForExistence(timeout: 5))
        shoot(app, "composer-62-pill-menu")
        item(app, "Open").tap()
        // A text view has its words as its value.
        let label = NSPredicate(format: "label CONTAINS 'struct ActivityLead'")
        let value = NSPredicate(format: "value CONTAINS 'struct ActivityLead'")
        waitFor("the file is open") {
            app.staticTexts.matching(label).firstMatch.exists || app.textViews.matching(value).firstMatch.exists
        }
        shoot(app, "composer-62-a-pill-opened")
    }

    // MARK: Agent, model and mode

    @MainActor func testPlan() {
        let app = open(1)
        closed(app).tap()
        let menu = app.buttons["model-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        shoot(app, "composer-65-agent-and-model")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
        // Claude's list has no row for it, as on the Mac; the words do it.
        text(app).typeText("/plan")
        waitFor("Send is on") { send(app).isEnabled }
        send(app).tap()
        let chip = app.buttons["plan-chip"]
        XCTAssertTrue(chip.waitForExistence(timeout: 5))
        shoot(app, "composer-69-plan-is-on", settled: composer(app))
        chip.tap()
        waitFor("Plan is off") { !chip.exists }
    }

    @MainActor func testModelsThatCannotLoad() {
        let app = open(72)
        closed(app).tap()
        XCTAssertTrue(text(app).waitForExistence(timeout: 5))
        app.buttons["model-menu"].tap()
        XCTAssertTrue(item(app, "Try again").waitForExistence(timeout: 10))
        shoot(app, "composer-72-models-cannot-load")
    }

    // MARK: Speaking

    @MainActor func testSpeaking() {
        let app = open(1, "-fixture-voice")
        app.buttons["composer-dictate"].tap()
        let said = app.staticTexts["dictation-words"]
        waitFor("the words come") { said.exists && said.label.hasPrefix("Yes, switch") }
        shoot(app, "composer-76-dictation")
        app.buttons["dictation-done"].tap()
        waitFor("they stand in the field") {
            (closed(app).exists ? closed(app).value as? String ?? "" : words(app)).hasPrefix("Yes, switch")
        }
        shoot(app, "composer-77-your-words", settled: composer(app))
    }

    // MARK: Kept

    @MainActor func testWordsAndTilesStayWhenYouLeaveTheChat() {
        let app = open(1)
        choose(app, from: app.buttons["composer-add"], "Another chat")
        XCTAssertTrue(app.buttons["chat-bottom-bar"].waitForExistence(timeout: 10))
        app.buttons["chat-bottom-bar"].tap()
        app.buttons["chats-done"].tap()
        waitFor("the chat is a tile") { tile(app, "Bottom bar").exists }
        text(app).tap()
        text(app).typeText("keep this")
        app.navigationBars.buttons.firstMatch.tap()
        waitFor("the chat is left") { !composer(app).exists }
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'iOS native redesign'")).firstMatch.tap()
        waitFor("both are there again") { tile(app, "Bottom bar").exists && words(app).contains("keep this") }
        shoot(app, "composer-07-kept", settled: composer(app))
    }
}

extension XCTestCase {
    /// The panel buttons belong to the app. Photos loads its grid separately, sometimes behind a first-use alert.
    @MainActor func pickerPhotos(_ app: XCUIApplication, below field: XCUIElement) -> [CGRect]? {
        let close = app.buttons["photos-close"], ok = app.buttons["OK"]
        guard close.waitForExistence(timeout: 20) else { return nil }
        var previous: [CGRect] = []
        let end = Date().addingTimeInterval(20)
        repeat {
            if ok.exists {
                ok.tap()
                guard ok.waitForNonExistence(timeout: 10) else { return nil }
                previous = []
            } else if close.isShown, field.exists {
                let top = field.frame.maxY
                let pictures = images(app).filter { $0.minY > top && (60...200).contains($0.width) }
                if pictures.count >= 4, pictures == previous { return pictures }
                previous = pictures
            } else {
                previous = []
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < end
        return nil
    }

    /// Give Photos time to lift the thumbnail before moving, then hold over the drop target before releasing.
    @MainActor func dragPhoto(_ photo: CGRect, in app: XCUIApplication, to y: CGFloat) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: photo.midX, dy: photo.midY)).press(
            forDuration: 2, thenDragTo: origin.withOffset(CGVector(dx: 200, dy: y)), withVelocity: 160, thenHoldForDuration: 2)
    }

    /// Where all pictures on the screen are. Read at once, since while the photos load one can go before its turn.
    @MainActor fileprivate func images(_ app: XCUIApplication) -> [CGRect] {
        func frames(in part: any XCUIElementSnapshot) -> [CGRect] {
            (part.elementType == .image ? [part.frame] : []) + part.children.flatMap { frames(in: $0) }
        }
        return (try? app.snapshot()).map { frames(in: $0) } ?? []
    }
}
