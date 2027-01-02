import XCTest

final class NewChatTests: SessionUploadCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func startApp(_ arguments: String..., persistent: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        if arguments.contains("-fixture-new-chat-working") { app.launchEnvironment["CHAT_LIST_EXAMPLE"] = "ready" }
        if persistent { app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString }
        app.launchForTest()
        enter(app)
        return app
    }

    @MainActor private func enter(_ app: XCUIApplication) {
        let workspace = app.buttons["workspace-" + Self.own]
        XCTAssertTrue(workspace.waitForExistence(timeout: 15))
        press(workspace)
        XCTAssertTrue(title(app).waitForExistence(timeout: 15))
        choose("Planning session", app)
        let expected = app.launchArguments.contains("-fixture-long-side-chat") ? "Check the notebook." : "What changed in the notebook?"
        XCTAssertTrue(message(app, expected).waitForExistence(timeout: 15))
    }

    @MainActor private func page(_ app: XCUIApplication) -> XCUIElement {
        let field = app.textViews["workspace-draft"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["close-new-chat"].isHittable)
        XCTAssertTrue(app.staticTexts["new-chat-title"].firstMatch.label == "New chat")
        XCTAssertFalse(app.buttons["repository-chip"].exists)
        return field
    }

    @MainActor func testTitleMoreAndListOpenTheSamePageAndPreserveTheOriginal() {
        let app = startApp()
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("Keep these words", into: app.textViews["composer-text"])
        press(title(app))
        XCTAssertTrue(app.buttons["New chat"].waitForExistence(timeout: 5))
        shoot(app, "chat-title-menu")
        press(app.buttons["New chat"])
        let field = page(app)
        XCTAssertEqual(field.value as? String, "")
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "chat-empty", settled: field)
        app.buttons["create-workspace"].press(forDuration: 1)
        XCTAssertFalse(app.buttons["Create without sending"].waitForExistence(timeout: 1))
        XCTAssertEqual(page(app).value as? String, "")
        press(app.buttons["close-new-chat"])
        press(app.buttons["More"].firstMatch)
        XCTAssertTrue(app.buttons["New chat"].waitForExistence(timeout: 5))
        shoot(app, "chat-more-menu")
        press(app.buttons["New chat"])
        XCTAssertEqual(page(app).value as? String, "")
        press(app.buttons["close-new-chat"])
        press(title(app))
        press(app.buttons["All chats"])
        XCTAssertTrue(app.buttons["New chat"].waitForExistence(timeout: 5))
        shoot(app, "chat-list-entry")
        XCTAssertFalse(app.buttons["new-chat-draft"].exists)
        XCTAssertEqual(app.buttons.matching(identifier: "New chat").count, 1)
        XCTAssertFalse(app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'chat-' AND label BEGINSWITH 'New chat'")).firstMatch.exists)
        shoot(app, "chat-no-draft")
        press(app.buttons["New chat"])
        type("Look at the bottom bar", into: page(app))
        shoot(app, "chat-written", settled: field)
        press(app.buttons["close-new-chat"])
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 5))
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        XCTAssertEqual(app.textViews["composer-text"].value as? String, "Keep these words")
    }

    /// The buttons fill the entire row. Measure the first strokes of their text in an idle sheet.
    @MainActor private func firstInk(_ row: XCUIElement) throws -> CGFloat {
        let frame = row.frame
        let image = try XCTUnwrap(row.screenshot().image.cgImage)
        let w = image.width, h = image.height
        var pixels = [UInt8](repeating: 0, count: w * h)
        try pixels.withUnsafeMutableBytes { bytes in
            let context = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                                bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(),
                                                bitmapInfo: CGImageAlphaInfo.none.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        }
        let background = Int(pixels[w * (h / 2)])
        let x = try XCTUnwrap((0..<w / 2).first { x in
            (0..<h).count { y in abs(Int(pixels[y * w + x]) - background) > 80 } >= 3
        })
        return frame.minX + CGFloat(x) * frame.width / CGFloat(w)
    }

    @MainActor private func checkDraftAlignment(_ app: XCUIApplication) throws {
        let draft = app.buttons["new-chat-draft"].firstMatch
        let chat = app.buttons["chat-chat-1"].firstMatch
        XCTAssertTrue(eventually { draft.exists && chat.exists && draft.isHittable && chat.isHittable })
        XCTAssertTrue(chat.label.hasPrefix("Planning session"))
        XCTAssertEqual(try firstInk(draft), try firstInk(chat), accuracy: 2)
    }

    @MainActor func testDraftSharesTheNameColumnAtAccessibilitySize() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        app.launchEnvironment["CHAT_LIST_EXAMPLE"] = "ready"
        app.launchForTest()
        enter(app)
        press(title(app))
        press(app.buttons["New chat"])
        type("Planning ahead", into: page(app))
        press(app.buttons["close-new-chat"])
        press(title(app))
        press(app.buttons["All chats"])
        try checkDraftAlignment(app)
        shoot(app, "chat-private-draft-large", settled: app.buttons["new-chat-draft"])
    }

    @MainActor func testDraftSurvivesTerminationAndCanBeDiscarded() throws {
        let app = startApp(persistent: true)
        press(title(app))
        press(app.buttons["New chat"])
        type("Check the margins", into: page(app))
        app.terminate()
        app.launchForTest()
        enter(app)
        press(title(app))
        press(app.buttons["All chats"])
        let draft = app.buttons["new-chat-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 5))
        XCTAssertTrue(draft.label.contains("Check the margins"))
        shoot(app, "chat-private-draft")
        try checkDraftAlignment(app)
        press(draft)
        XCTAssertEqual(page(app).value as? String, "Check the margins")
        press(app.buttons["close-new-chat"])
        press(title(app))
        press(app.buttons["All chats"])
        XCTAssertTrue(draft.waitForExistence(timeout: 5))
        draft.swipeLeft()
        press(app.buttons["Delete"].firstMatch)
        XCTAssertTrue(draft.waitForNonExistence(timeout: 5))
        app.terminate()
        app.launchForTest()
        enter(app)
        press(title(app))
        press(app.buttons["New chat"])
        XCTAssertEqual(page(app).value as? String, "")
    }

    @MainActor func testAReplyInTheOriginalChatCannotChangeTheDraftRecipient() {
        let app = startApp("-fixture-new-attachments", persistent: true)
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        let menu = app.buttons["model-menu"]
        press(menu)
        press(app.buttons["Other agents"])
        press(app.buttons["Codex"].firstMatch)
        press(menu)
        press(app.buttons["Mode"].firstMatch)
        press(app.buttons["Plan"].firstMatch)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.15)).tap()
        type("Check these margins", into: field)
        press(app.buttons["add-attachment"])
        press(app.buttons["Photos"])
        XCTAssertTrue(app.buttons["composer-tile-remove"].waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { app.buttons["create-workspace"].isEnabled })
        press(app.buttons["close-new-chat"])
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("A separate reply", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        XCTAssertTrue(message(app, "A separate reply").waitForExistence(timeout: 10))
        app.terminate()
        app.launchForTest()
        enter(app)
        press(title(app))
        press(app.buttons["All chats"])
        press(app.buttons["new-chat-draft"])
        XCTAssertEqual(page(app).value as? String, "Check these margins")
        XCTAssertTrue(app.buttons["composer-tile-remove"].exists)
        XCTAssertTrue(eventually { (menu.value as? String)?.contains("GPT") == true })
        press(menu)
        press(app.buttons["Mode"].firstMatch)
        XCTAssertTrue(app.buttons["Plan"].firstMatch.isSelected)
        shoot(app, "chat-restored-recipient")
    }

    @MainActor func testBranchThroughAnswerIsOneRemovableTile() {
        let app = startApp("-fixture-long-side-chat")
        let answer = words(app, "The notebook is ready.")
        XCTAssertTrue(answer.waitForExistence(timeout: 15))
        hold(answer)
        press(app.buttons["Side chat from here"])
        let field = page(app)
        type("Check the examples", into: field)
        XCTAssertEqual(app.buttons.matching(identifier: "composer-tile-remove").count, 1)
        let tile = element(app, "composer-tile")
        XCTAssertEqual(tile.label, "Planning session")
        XCTAssertEqual(tile.value as? String, "Up to this answer")
        XCTAssertGreaterThanOrEqual(tile.frame.height, 64, "As high as the chat’s own tiles")
        shoot(app, "chat-through-answer", settled: field)
        press(app.buttons["composer-tile-remove"])
        XCTAssertEqual(field.value as? String, "Check the examples")
        press(app.buttons["close-new-chat"])
        XCTAssertTrue(answer.waitForExistence(timeout: 5))
    }

    @MainActor func testLargestSizeStillHasTheTitleAndClose() {
        let app = startApp("-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        press(title(app))
        // At maximum text size the native menu lazily creates several pages of chat rows.
        let menu = app.collectionViews.firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        let newChat = menu.buttons["New chat"]
        for _ in 0..<8 where !newChat.exists || !newChat.isHittable {
            let start = menu.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            let end = menu.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
            start.press(forDuration: 0.05, thenDragTo: end)
        }
        XCTAssertTrue(eventually { newChat.exists && newChat.isHittable })
        shoot(app, "chat-largest-menu", settled: newChat)
        press(newChat)
        let field = page(app)
        let long = Array(repeating: "Look at the bottom bar", count: 10).joined(separator: " ")
        type(long, into: field)
        let expand = app.buttons["expand-new-message"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        XCTAssertEqual(expand.label, "Expand message")
        XCTAssertEqual(field.value as? String, long)
        shoot(app, "chat-largest", settled: field)
        let height = field.frame.height
        for expanded in [true, false] {
            press(expand)
            XCTAssertTrue(eventually { expand.label == (expanded ? "Collapse message" : "Expand message") })
            XCTAssertTrue(eventually { expanded ? field.frame.height > height : abs(field.frame.height - height) < 1 })
            let heading = app.staticTexts["new-chat-title"].firstMatch
            XCTAssertTrue(app.buttons["close-new-chat"].isHittable)
            XCTAssertTrue(heading.exists)
            XCTAssertEqual(heading.label, "New chat")
            XCTAssertTrue(app.frame.contains(heading.frame))
            XCTAssertTrue(heading.frame.maxY < field.frame.minY)
            XCTAssertTrue(expand.isHittable && field.isHittable && app.buttons["create-workspace"].isEnabled)
            XCTAssertEqual(field.value as? String, long)
            shoot(app, expanded ? "chat-largest-expanded" : "chat-largest-collapsed", settled: field)
        }
        press(app.buttons["close-new-chat"])
        XCTAssertTrue(field.waitForNonExistence(timeout: 5))
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 5))
    }

    @MainActor func testPictureAloneSurvivesRelaunchAndPasteKeepsText() {
        let app = startApp("-fixture-new-attachments", "-fixture-new-paste", "-fixture-new-chat-photo", persistent: true)
        press(title(app))
        press(app.buttons["New chat"])
        _ = page(app)
        press(app.buttons["add-attachment"])
        press(app.buttons["Photos"])
        let remove = app.buttons.matching(identifier: "composer-tile-remove")
        XCTAssertTrue(remove.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { app.buttons["create-workspace"].isEnabled })
        press(app.buttons["close-new-chat"])
        app.terminate()
        app.launchForTest()
        enter(app)
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        XCTAssertEqual(remove.count, 1)
        field.press(forDuration: 1.2)
        press(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch)
        XCTAssertTrue(remove.element(boundBy: 1).waitForExistence(timeout: 5))
        type("Keep these words", into: field)
        shoot(app, "chat-photo-paste", settled: field)
        press(remove.firstMatch)
        XCTAssertEqual(field.value as? String, "Keep these words")
        XCTAssertEqual(remove.count, 1)
        XCTAssertTrue(eventually { app.buttons["create-workspace"].isEnabled })
        press(app.buttons["create-workspace"])
        XCTAssertTrue(message(app, "Keep these words").waitForExistence(timeout: 20))
        XCTAssertTrue(element(app, "session-photo").waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["queue-card"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually(12) { (self.title(app).value as? String)?.contains("Keep these words") == true })
        shoot(app, "chat-photo-sent")
        press(title(app))
        press(app.buttons["All chats"])
        XCTAssertTrue(element(app, "chats-sheet").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["new-chat-draft"].exists)
    }

    @MainActor func testImplementStartsWithOnlyThePlanAndOpensTheOriginal() {
        let app = startApp("-fixture-codex-plan", UUID().uuidString, "-fixture-new-chat-plan")
        choose("Plan review", app)
        press(app.buttons["plan-more"])
        XCTAssertTrue(app.buttons["Implement in new chat"].waitForExistence(timeout: 5))
        shoot(app, "chat-implement-menu")
        press(app.buttons["Implement in new chat"])
        let plan = app.buttons["new-chat-plan"]
        XCTAssertTrue(plan.waitForExistence(timeout: 10))
        XCTAssertTrue(plan.label.contains("Plan review"))
        XCTAssertFalse(app.textViews["workspace-draft"].exists)
        // Only the fixture's accepted list can supply this title.
        XCTAssertTrue(eventually(12) { (self.title(app).value as? String)?.contains("Accepted implementation") == true })
        shoot(app, "chat-implementation", settled: plan)
        press(plan)
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
        let step = element(app, "plan-sheet").descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'Use the run stream.'")).firstMatch
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["plan-approve"].exists)
    }

    @MainActor func testNoCreationInEitherReadOnlyMenuOrList() throws {
        let org = "22222222-2222-4222-8222-222222222222"
        for (workspace, state) in [("44444444-4444-4444-8444-444444444444", "View only"),
                                   ("22222222-aaaa-4222-8222-222222222222", "Archived")] {
            let app = XCUIApplication()
            app.launchArguments = ["-fixture-account"]
            app.launchForTest()
            app.open(try XCTUnwrap(URL(string: "build.zeros.ios.alpha://workspace/\(org)/\(workspace)")))
            XCTAssertTrue(title(app).waitForExistence(timeout: 20))
            choose("Planning session", app)
            XCTAssertTrue(app.staticTexts[state].waitForExistence(timeout: 10))
            XCTAssertFalse(element(app, "composer").exists || app.textViews["workspace-draft"].exists)
            press(app.buttons["More"].firstMatch)
            XCTAssertTrue(app.buttons["Details"].firstMatch.waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["New chat"].exists)
            shoot(app, "chat-\(state)-more")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.8)).tap()
            press(title(app))
            XCTAssertTrue(app.buttons["All chats"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["New chat"].exists)
            shoot(app, "chat-\(state)-title")
            press(app.buttons["All chats"])
            XCTAssertTrue(element(app, "chats-sheet").waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["New chat"].exists || app.buttons["new-chat-draft"].exists)
            shoot(app, "chat-\(state)-list")
            app.terminate()
        }
    }
    @MainActor func testAWorkingChatIsNamedAndTheModelCanChangeBeforeSending() {
        let app = startApp("-fixture-new-chat-working", "-fixture-stop-pending", "-fixture-working-after-send")
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.contains("Working") == true })
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        let advisory = app.staticTexts["new-chat-working"]
        XCTAssertTrue(advisory.waitForExistence(timeout: 5))
        XCTAssertEqual(advisory.label, "“Planning session” works in the same files.")
        shoot(app, "chat-working", settled: advisory)
        let menu = app.buttons["model-menu"]
        press(menu)
        press(app.buttons["Other agents"])
        let codex = app.buttons["Codex"].firstMatch
        XCTAssertTrue(codex.waitForExistence(timeout: 5))
        shoot(app, "chat-agents", settled: codex)
        press(codex)
        XCTAssertTrue(eventually { (menu.value as? String)?.contains("5.5") == true })
        press(menu)
        press(app.buttons["Mode"].firstMatch)
        press(app.buttons["Plan"].firstMatch)
        shoot(app, "chat-mode")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.15)).tap()
        type("Look at the bottom bar", into: field)
        press(app.buttons["create-workspace"])
        XCTAssertTrue(message(app, "Look at the bottom bar").waitForExistence(timeout: 10))
        XCTAssertTrue(eventually(12) { (self.title(app).value as? String)?.contains("Look at the bottom bar") == true })
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.hasSuffix("Working") == true })
        shoot(app, "chat-sent")
        press(title(app))
        let chats = app.collectionViews.containing(.button, identifier: "All chats").firstMatch
        let opened = chats.waitForExistence(timeout: 5)
        let tree = XCTAttachment(string: opened ? chats.debugDescription : app.collectionViews.debugDescription)
        tree.name = "Working chat menu accessibility"
        add(tree)
        XCTAssertTrue(opened, "The title menu did not expose All chats")
        func row(_ name: String) -> XCUIElement {
            let items = chats.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name))
            XCTAssertTrue(items.firstMatch.waitForExistence(timeout: 5), "Missing menu button for " + name)
            XCTAssertEqual(items.count, 1, "Ambiguous menu button for " + name)
            let item = items.firstMatch
            XCTAssertTrue(item.label.hasPrefix(name), item.label)
            XCTAssertTrue(item.wait(for: \.isHittable, toEqual: true, timeout: 5), "Cannot tap " + name)
            return item
        }
        let selected = row("Look at the bottom bar")
        let previous = row("Planning session")
        let idle = row("Empty session")
        XCTAssertTrue(selected.isSelected, "The new chat should be checked")
        XCTAssertFalse(previous.isSelected)
        XCTAssertLessThan(selected.frame.minY, previous.frame.minY)
        XCTAssertLessThan(previous.frame.minY, idle.frame.minY)
        XCTAssertEqual(chats.buttons.firstMatch.label, selected.label)
        XCTAssertEqual(chats.buttons.firstMatch.identifier, selected.identifier)
        for working in [selected, previous] {
            XCTAssertGreaterThan(working.frame.height, idle.frame.height, working.label + " should have a second line")
            // Older menus expose only the title. Newer ones may expose the subtitle separately.
            if #available(iOS 27, *) {
                let subtitles = chats.staticTexts.matching(identifier: "Working").allElementsBoundByIndex
                XCTAssertTrue(working.label.contains("Working") || subtitles.contains { working.frame.intersects($0.frame) },
                              "Missing Working subtitle for " + working.label)
            }
        }
        shoot(app, "chat-sent-menu", settled: selected)
        press(previous)
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.contains("Planning session") == true })
        press(title(app))
        XCTAssertTrue(previous.waitForExistence(timeout: 5))
        XCTAssertTrue(previous.isSelected)
        XCTAssertFalse(selected.isSelected)
        press(selected)
        XCTAssertTrue(message(app, "Look at the bottom bar").waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.contains("Look at the bottom bar") == true })
        press(title(app))
        XCTAssertTrue(selected.waitForExistence(timeout: 5))
        XCTAssertTrue(selected.isSelected)
        press(app.buttons["All chats"])
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'chat-'"))
        let original = rows.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch
        let sent = rows.matching(NSPredicate(format: "label BEGINSWITH 'Look at the bottom bar'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        XCTAssertTrue(original.exists && sent.frame.minY < original.frame.minY)
        XCTAssertTrue(sent.label.contains("Working") && original.label.contains("Working"))
        shoot(app, "chat-list", settled: sent)
        press(original)
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        XCTAssertTrue(eventually { menu.value as? String == "Opus 5.5" })
        press(title(app))
        press(app.buttons["New chat"])
        _ = page(app)
        // From the original chat only a confirmed live snapshot can name the new one.
        XCTAssertTrue(eventually { advisory.exists && advisory.label == "“Look at the bottom bar” works in the same files." })
        XCTAssertTrue(eventually { (menu.value as? String)?.contains("GPT") == true })
        press(menu)
        press(app.buttons["Mode"])
        XCTAssertTrue(app.buttons["Plan"].firstMatch.isSelected)
    }

    @MainActor func testActivityEndsAndAccessChangesWhileTyping() {
        let app = startApp("-fixture-new-chat-access")
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.contains("Working") == true })
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        let notice = app.staticTexts["new-chat-working"]
        XCTAssertTrue(notice.waitForExistence(timeout: 5))
        type("Check the bottom bar", into: field)
        let event = app.buttons["new-chat-event"]
        press(event)
        XCTAssertTrue(notice.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Check the bottom bar")
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
        shoot(app, "chat-lost-coverage", settled: field)
        press(event)
        XCTAssertTrue(notice.waitForExistence(timeout: 5))
        XCTAssertEqual(notice.label, "“Planning session” works in the same files.")
        shoot(app, "chat-reconnected", settled: notice)
        press(event)
        XCTAssertTrue(notice.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Check the bottom bar")
        shoot(app, "chat-work-ended", settled: field)
        press(event)
        XCTAssertTrue(field.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["View only"].waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "composer").exists || app.buttons["create-workspace"].exists)
        XCTAssertTrue(message(app, "What changed in the notebook?").exists)
        press(title(app))
        XCTAssertTrue(app.buttons["All chats"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["New chat"].exists)
        shoot(app, "chat-access-ended")
    }

    @MainActor func testMissingAgentRequiresAReplacementInTheSameDraft() {
        let app = startApp("-fixture-missing-agent")
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        type("Keep the words", into: field)
        XCTAssertTrue(words(app, "Cursor isn’t set up").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
        shoot(app, "chat-missing-agent")
        press(app.buttons["model-menu"])
        press(app.buttons["Other agents"].firstMatch)
        press(app.buttons["Codex"].firstMatch)
        XCTAssertEqual(field.value as? String, "Keep the words")
        press(app.buttons["create-workspace"])
        XCTAssertTrue(message(app, "Keep the words").waitForExistence(timeout: 10))
        choose("Planning session", app)
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 5))
        XCTAssertFalse(message(app, "Keep the words").exists)
    }

    @MainActor func testSleepLastsThroughTypingAndSendTransfersOnceToTheWaitingCard() {
        // Establish a prior visit even on a fresh install, then copy an actual picture before returning.
        let app = startApp("-fixture-asleep", "-fixture-new-chat-wake")
        app.terminate()
        app.launchArguments.append("-fixture-new-paste")
        app.launchForTest()
        enter(app)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        type("Check the bottom bar", into: field)
        XCTAssertFalse(app.staticTexts["new-chat-working"].exists)
        shoot(app, "chat-asleep", settled: field)
        press(app.buttons["create-workspace"])
        let card = app.buttons["queue-card"]
        XCTAssertTrue(eventually(12) { card.exists && card.label.contains("Waiting for the workspace") })
        XCTAssertFalse(message(app, "Check the bottom bar").exists)
        XCTAssertEqual(card.label, "Check the bottom bar, Waiting for the workspace")
        XCTAssertFalse(paste.exists)
        XCTAssertTrue(app.buttons["composer-field"].isHittable)
        // The workspace leads, as it still does when the message is out.
        XCTAssertEqual(title(app).label, "Recently revisited")
        XCTAssertFalse(app.showsKeyboard)
        shoot(app, "chat-waking", settled: card)
        press(card)
        let waiting = row(app, "Check the bottom bar")
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        XCTAssertEqual(app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH 'queued-' AND label == 'Check the bottom bar'")).count, 1)
        XCTAssertTrue(card.exists && card.label.contains("Waiting for the workspace"))
        XCTAssertFalse(card.label.contains("queued message"))
        XCTAssertFalse(words(app, "1 queued message").exists)
        XCTAssertFalse(paste.exists)
        XCTAssertLessThan(waiting.frame.minY, card.frame.minY)
        shoot(app, "chat-queued", settled: waiting)
        press(card)
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 5))
        XCTAssertEqual(card.label, "Check the bottom bar, Waiting for the workspace")
        XCTAssertFalse(paste.exists)
        press(app.buttons["composer-field"])
        XCTAssertTrue(eventually { app.showsKeyboard && app.textViews["composer-text"].exists })
    }

    @MainActor func testOfflineAndInlineSpeechKeepTheFirstMessage() {
        let app = startApp("-fixture-offline", "-fixture-voice")
        press(title(app))
        press(app.buttons["New chat"])
        let field = page(app)
        press(app.buttons["voice"])
        let speech = app.staticTexts["dictation-words"]
        XCTAssertTrue(eventually(8) { speech.exists && speech.label.contains("switch them") })
        shoot(app, "chat-dictation", settled: speech)
        press(app.buttons["dictation-done"])
        XCTAssertTrue(eventually { (field.value as? String)?.contains("switch them") == true })
        press(app.buttons["create-workspace"])
        let card = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) { card.exists && card.label.contains("Waiting for connection") })
        shoot(app, "chat-offline", settled: card)
    }
}
