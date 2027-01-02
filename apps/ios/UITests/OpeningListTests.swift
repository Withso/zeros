import XCTest

final class OpeningListTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func home(_ example: String, cache: String? = nil, largest: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        if largest { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
        app.launchEnvironment["CHAT_LIST_EXAMPLE"] = example
        app.launchEnvironment["OPENING_CACHE"] = cache
        app.launchForTest()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].firstMatch
        XCTAssertTrue(eventually(15) { workspace.exists && workspace.isHittable && workspace.isEnabled })
        workspace.tap()
        return app
    }

    @MainActor private func waiting(_ app: XCUIApplication) -> XCUIElement {
        let event = app.buttons["opening-event"].firstMatch
        XCTAssertTrue(element(app, "session-skeleton").waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { event.exists && event.value as? String == "online 1" })
        return event
    }

    @MainActor private func write(_ words: String, in app: XCUIApplication) {
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type(words, into: app.textViews["composer-text"].firstMatch)
    }

    @MainActor func testCompactFieldStaysInPlaceWhileChoosingAChat() {
        for focused in [false, true] {
            let app = home("opening")
            let event = waiting(app)
            if focused {
                write("New words", in: app)
                XCTAssertTrue(eventually { app.showsKeyboard })
                XCTAssertFalse(app.buttons["composer-send"].isEnabled)
            } else {
                XCTAssertEqual(app.buttons["composer-field"].frame.height, 48, accuracy: 1)
            }
            let opening = element(app, "opening-composer")
            XCTAssertTrue(opening.waitForExistence(timeout: 5))
            shoot(app, focused ? "field-opening-focused" : "field-opening-closed", settled: opening)
            let before = opening.frame
            XCTAssertEqual(before.height, focused ? 87 : 48, accuracy: 1)
            XCTAssertEqual(before.minX, focused ? 10 : 16, accuracy: 1)
            XCTAssertEqual(before.width, app.frame.width - 2 * before.minX, accuracy: 1)
            if !focused { XCTAssertEqual(app.frame.maxY - before.maxY, 24, accuracy: 1) }

            press(event)
            let composer = element(app, "composer")
            XCTAssertTrue(composer.waitForExistence(timeout: 10))
            XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
            shoot(app, focused ? "field-arrived-focused" : "field-arrived-closed", settled: composer)
            XCTAssertEqual(composer.frame.minX, before.minX, accuracy: 1)
            XCTAssertEqual(composer.frame.maxY, before.maxY, accuracy: 1)
            XCTAssertEqual(composer.frame.width, before.width, accuracy: 1)
            XCTAssertEqual(composer.frame.height, before.height, accuracy: 1)
            if focused {
                let field = app.textViews["composer-text"]
                XCTAssertEqual(field.value as? String, "New words")
                XCTAssertEqual(field.value(forKey: "hasKeyboardFocus") as? Bool, true)
                XCTAssertTrue(eventually { app.buttons["composer-send"].isEnabled })
            } else {
                app.buttons["composer-field"].tap()
                XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
            }
            app.terminate()
        }
    }

    @MainActor func testWritingBeforeTheListArrivesKeepsTheKeyboardAndBothDrafts() {
        let app = home("opening", cache: UUID().uuidString)
        let event = waiting(app)
        write("New words", in: app)
        let send = app.buttons["composer-send"].firstMatch
        XCTAssertTrue(send.exists && !send.isEnabled)
        press(event)
        let field = app.textViews["composer-text"].firstMatch
        XCTAssertTrue(eventually(10) { field.exists && field.value as? String == "Already here\n\nNew words" })
        XCTAssertEqual(field.value(forKey: "hasKeyboardFocus") as? Bool, true)
        field.typeText(" here")
        XCTAssertEqual(field.value as? String, "Already here\n\nNew words here")
        XCTAssertTrue(send.isEnabled)
        XCTAssertFalse(words(app, "You said: New words").exists)
    }

    @MainActor func testAnOpeningFailureKeepsTheWordsForNextLaunch() {
        let cache = UUID().uuidString
        let app = home("failure", cache: cache)
        let event = waiting(app)
        write("Keep through restart", in: app)
        press(event)
        XCTAssertTrue(app.buttons["Try again"].waitForExistence(timeout: 10))
        app.terminate()
        let next = home("ready", cache: cache)
        XCTAssertTrue(words(next, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        press(next.buttons["composer-field"])
        let field = next.textViews["composer-text"].firstMatch
        XCTAssertTrue(eventually { field.exists && field.value as? String == "Keep through restart" })
    }

    @MainActor func testAFailedMoveKeepsTheOpeningFieldAndWordsVisible() {
        let app = home("move-failure", cache: UUID().uuidString)
        let event = waiting(app)
        write("Only for this chat", in: app)
        press(event)
        XCTAssertTrue(app.buttons["Try again"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.textViews["composer-text"].firstMatch.value as? String, "Only for this chat")
        XCTAssertFalse(words(app, "You said: What changed in the notebook?").exists)
    }

    @MainActor func testStoppedSetupRetrySurvivesRelaunch() {
        let cache = UUID().uuidString
        let app = home("retry-stop", cache: cache)
        press(app.buttons["setup-again"].firstMatch)
        press(app.buttons["setup-show"].firstMatch)
        XCTAssertTrue(app.staticTexts["Stopped retry"].waitForExistence(timeout: 10))
        app.terminate()
        let next = home("retry-stopped", cache: cache)
        XCTAssertTrue(next.buttons["setup-again"].waitForExistence(timeout: 10))
        press(next.buttons["setup-show"].firstMatch)
        XCTAssertTrue(next.staticTexts["Stopped retry"].waitForExistence(timeout: 10))
    }

    @MainActor func testAViewerHasNoFieldWhileChoosingAChat() {
        let app = home("viewer")
        let event = waiting(app)
        XCTAssertFalse(app.buttons["composer-field"].exists || app.textViews["composer-text"].exists)
        press(event)
        XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["composer-field"].exists || app.textViews["composer-text"].exists)
    }

    @MainActor func testTheFirstAcceptedWordsNameTheNewChatInTheList() {
        let app = home("ready")
        let title = app.buttons["session-title"].firstMatch
        press(title)
        press(app.buttons["New chat"].firstMatch)
        let heading = app.staticTexts["new-chat-title"]
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
        XCTAssertEqual(heading.label, "New chat")
        type("Check the notebook and the tests again", into: app.textViews["workspace-draft"])
        press(app.buttons["create-workspace"])
        XCTAssertTrue(eventually(12) { (title.value as? String)?.contains("Check the notebook and the tests") == true })
        press(title)
        press(app.buttons["All chats"].firstMatch)
        XCTAssertTrue(words(app, "Check the notebook and the tests").waitForExistence(timeout: 5))
    }

    /// The chat underneath the sheet still has the same words in its text views.
    @MainActor private func prompt(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
    }

    @MainActor private func mine(_ example: String) {
        let app = home(example)
        XCTAssertTrue(words(app, "You said: Unknown writer").waitForExistence(timeout: 15))
        press(app.buttons["More"].firstMatch)
        press(app.buttons["Your messages"].firstMatch)
        let latest = prompt(app, "My latest note")
        XCTAssertTrue(latest.waitForExistence(timeout: 12))
        XCTAssertFalse(prompt(app, "Unknown writer").exists)
        XCTAssertFalse(prompt(app, "Another writer").exists)
        XCTAssertFalse(prompt(app, "Quiet context").exists || prompt(app, "Retracted context").exists)
        shoot(app, "your-messages-" + example, settled: latest)
        let first = prompt(app, "My first note")
        XCTAssertTrue(latest.label.contains("before the next release"))
        XCTAssertEqual(latest.frame.height, first.frame.height, accuracy: 1)
        press(first)
        XCTAssertTrue(app.navigationBars["Your messages"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually(10) { self.words(app, "You said: My first note").isHittable })
    }

    @MainActor func testOnlyMyMessagesAcrossTwoSenderBatches() { mine("mine") }
    @MainActor func testOnlyMyMessagesWhenThePromptIndexIsOffline() { mine("held") }

    @MainActor func testBothChatListsMarkTheDraftUntilItIsSent() {
        let app = home("ready")
        let title = app.buttons["session-title"].firstMatch
        XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        write("Check tomorrow", in: app)
        press(title)
        let planning = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        XCTAssertTrue(planning.label.contains("Draft"), "\(planning.label)\n\(planning.debugDescription)")
        press(app.buttons["All chats"].firstMatch)
        XCTAssertTrue(app.navigationBars["Chats"].waitForExistence(timeout: 5))
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        XCTAssertTrue(planning.isSelected)
        XCTAssertTrue(planning.label.contains("Draft"), "\(planning.label)\n\(planning.debugDescription)")
        press(app.navigationBars["Chats"].buttons.firstMatch)
        press(app.buttons["composer-send"].firstMatch)
        XCTAssertTrue(words(app, "You said: Check tomorrow").waitForExistence(timeout: 10))
        press(title)
        XCTAssertTrue(planning.waitForExistence(timeout: 5))
        XCTAssertFalse(planning.label.contains("Draft"), "\(planning.label)\n\(planning.debugDescription)")
    }

    @MainActor func testTheButtonsOfAFailedSetupStandInLineAtTheLargestText() {
        let app = home("setup", largest: true)
        let show = app.buttons["setup-show"].firstMatch, again = app.buttons["setup-again"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 10))
        XCTAssertEqual(show.frame.minX, again.frame.minX, accuracy: 1)
        XCTAssertLessThan(show.frame.maxY, again.frame.midY)
        shoot(app, "dock-setup-failed-largest", settled: show)
    }

    @MainActor func testAnotherFailedSetupStaysAndShowReadsTheLatestAttempt() {
        let app = home("setup")
        let show = app.buttons["setup-show"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "The setup failed").exists)
        XCTAssertTrue(show.isHittable && app.buttons["setup-again"].isHittable)
        XCTAssertFalse(app.buttons["session-pull-request"].exists || app.buttons["session-setup"].exists)
        shoot(app, "dock-setup-failed", settled: show)
        press(show)
        XCTAssertTrue(app.staticTexts["First attempt failed"].waitForExistence(timeout: 5))
        press(app.navigationBars["Setup"].buttons.firstMatch)
        press(app.buttons["setup-again"].firstMatch)
        press(show)
        XCTAssertTrue(app.staticTexts["Second attempt failed"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.staticTexts["First attempt failed"].exists)
    }

    @MainActor func testALongPasteBecomesAFileBeforeTheChatOpens() {
        let app = home("paste")
        let event = waiting(app)
        press(app.buttons["composer-field"])
        let field = app.textViews["composer-text"].firstMatch
        XCTAssertTrue(eventually { field.exists && field.value(forKey: "hasKeyboardFocus") as? Bool == true })
        hold(field)
        press(app.descendants(matching: .any)["Paste"].firstMatch)
        let pasted = words(app, "Pasted text")
        XCTAssertTrue(pasted.waitForExistence(timeout: 5))
        press(event)
        XCTAssertTrue(words(app, "You said: What changed in the notebook?").waitForExistence(timeout: 10))
        XCTAssertTrue(pasted.exists)
    }

    @MainActor func testSharedAuthorsAreKnownOnAnOfflineRestart() {
        let cache = UUID().uuidString
        let app = home("mine", cache: cache)
        XCTAssertTrue(words(app, "You said: Unknown writer").waitForExistence(timeout: 15))
        press(app.buttons["More"].firstMatch)
        press(app.buttons["Your messages"].firstMatch)
        XCTAssertTrue(prompt(app, "My latest note").waitForExistence(timeout: 10))
        app.terminate()
        let offline = home("offline-list", cache: cache)
        XCTAssertTrue(words(offline, "You said: Unknown writer").waitForExistence(timeout: 15))
        press(offline.buttons["More"].firstMatch)
        press(offline.buttons["Your messages"].firstMatch)
        XCTAssertTrue(prompt(offline, "My latest note").waitForExistence(timeout: 8))
        XCTAssertTrue(prompt(offline, "My first note").exists)
        XCTAssertFalse(prompt(offline, "Another writer").exists || prompt(offline, "Unknown writer").exists)
    }

    @MainActor func testSetupOfASecondRepositoryCanBeRetried() {
        let app = home("repositories")
        press(app.buttons["setup-again"].firstMatch)
        press(app.buttons["setup-show"].firstMatch)
        XCTAssertTrue(app.staticTexts["Tried second repository"].waitForExistence(timeout: 8))
    }

    @MainActor func testAMissingFileExplainsTheEmptyPreview() {
        let app = home("file")
        press(app.buttons["session-file"].firstMatch)
        XCTAssertTrue(app.staticTexts["This file no longer exists"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["file-share"].isEnabled)
    }

    @MainActor func testRefusedMessageKeepsRetrySeparateFromOpeningTheList() {
        let app = home("retry-once")
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 10))
        let text = "Check the changes before saving the updated document"
        write(text, in: app)
        press(app.buttons["composer-send"])
        let card = app.buttons["queue-card"], retry = app.buttons["retry-send"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.hasPrefix(text))
        XCTAssertTrue(card.label.contains("Couldn’t be sent"))
        XCTAssertFalse(card.label.contains("queued message"))
        shoot(app, "waiting-refused", settled: card)
        press(card)
        XCTAssertTrue(row(app, text).waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "retry-send").count, 1)
        press(card)
        XCTAssertTrue(row(app, text).waitForNonExistence(timeout: 5))
        let sent = words(app, "You said: " + text)
        XCTAssertFalse(sent.exists)
        press(retry)
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        goes(app, "queue-card")
        goes(app, "retry-send")
    }

    @MainActor func testErrorOpensWaitingMessagesAndReturnsAfterDeletingOne() {
        let app = home("waiting-error")
        let link = app.buttons["waiting-messages"]
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 10))
        for (index, text) in ["Read the logs", "Check the report"].enumerated() {
            write(text, in: app)
            press(app.buttons["composer-send"])
            let count = index == 0 ? "1 message waits" : "2 messages wait"
            XCTAssertTrue(eventually { link.exists && link.label.contains(count) })
        }
        XCTAssertTrue(link.label.contains("Some work was lost"))
        XCTAssertTrue(link.label.contains("The workspace was rebuilt"))
        XCTAssertTrue(app.buttons["trouble-act"].isHittable)
        XCTAssertFalse(app.buttons["queue-card"].exists)
        XCTAssertTrue(app.showsKeyboard)
        closeDockKeyboard(app)
        XCTAssertTrue(link.isHittable && link.label.contains("2 messages wait"))
        XCTAssertEqual(app.buttons["composer-field"].frame.height, 48, accuracy: 1)
        shoot(app, "waiting-error", settled: link)
        press(link)
        let last = row(app, "Check the report")
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertFalse(link.exists || app.buttons["trouble-act"].exists)
        XCTAssertFalse(app.showsKeyboard)
        XCTAssertTrue(row(app, "Read the logs").isHittable && last.isHittable)
        shoot(app, "waiting-error-open", settled: last)
        hold(last)
        press(app.buttons["Delete"])
        XCTAssertTrue(last.waitForNonExistence(timeout: 5))
        press(app.buttons["queue-card"])
        XCTAssertTrue(eventually { link.exists && link.label.contains("1 message waits") })
        XCTAssertTrue(app.buttons["trouble-act"].isHittable)
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testWaitingActionsAtLargestTextSize() {
        let app = home("refused", largest: true)
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 10))
        write("Check the notes", in: app)
        press(app.buttons["composer-send"])
        let card = app.buttons["queue-card"], retry = app.buttons["retry-send"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        shoot(app, "waiting-largest", settled: retry)
        XCTAssertTrue(card.isHittable && retry.isHittable)
        XCTAssertGreaterThanOrEqual(card.frame.height, 44)
        XCTAssertGreaterThanOrEqual(retry.frame.height, 44)
        XCTAssertLessThanOrEqual(card.frame.maxY, retry.frame.minY)
    }
}
