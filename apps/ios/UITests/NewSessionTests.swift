import XCTest

final class NewSessionTests: SessionCase {
    @MainActor private func home(_ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchForTest()
        return app
    }

    @MainActor private func open(_ app: XCUIApplication) -> XCUIElement {
        let start = app.buttons["New Workspace"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        return field
    }

    @MainActor func testInterruptedDraftSurvivesRelaunch() {
        let app = home()
        let field = open(app)
        field.tap()
        field.typeText("Keep this draft")
        XCTAssertEqual(field.value as? String, "Keep this draft")
        app.terminate()
        app.launchForTest()
        let again = open(app)
        XCTAssertEqual(again.value as? String, "Keep this draft")
        again.typeText(" and the rest")
        XCTAssertEqual(again.value as? String, "Keep this draft and the rest")
        close(app)
        XCTAssertEqual(app.buttons["New Workspace"].value as? String, "Keep this draft and the rest")
    }

    @MainActor func testDictationKeepsWordsWithoutCreating() {
        let app = home(["-fixture-voice"])
        let field = open(app)
        app.buttons["repository-chip"].tap()
        let project = app.buttons["repo-example/project"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        app.buttons["voice"].tap()
        let speech = app.descendants(matching: .any)["dictation-words"].firstMatch
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: "Yes, switch them, and make the timing match the desktop", timeout: 8))
        app.buttons["dictation-done"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Yes, switch them, and make the timing match the desktop")
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor private func prepareDictation(_ app: XCUIApplication, entry: XCUIElement) throws -> XCUIElement {
        chooseProject(app)
        app.buttons["add-attachment"].tap()
        app.buttons["Photos"].tap()
        let tile = app.descendants(matching: .any)["composer-tile"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        entry.tap()
        entry.typeText("reply.")
        let typed = expectation(for: NSPredicate(format: "value == %@", "reply."), evaluatedWith: entry)
        wait(for: [typed], timeout: 5)

        func selection() throws -> NSRange {
            let measure = app.buttons["new-session-measure"]
            let previous = measure.label
            measure.tap()
            let reading = measure.label
            guard reading != previous else { throw Failure.invalidMeasurement }
            let range = reading.split(separator: " ").prefix(2).compactMap { Int($0) }
            guard range.count == 2 else { throw Failure.invalidMeasurement }
            return NSRange(location: range[0], length: range[1])
        }

        // The simulator can consume the first hardware key to switch keyboards.
        var caret = try selection()
        for _ in 0..<4 {
            guard caret == NSRange(location: 6, length: 0) else { break }
            app.typeKey(.leftArrow, modifierFlags: [])
            caret = try selection()
        }
        guard caret == NSRange(location: 5, length: 0) else {
            XCTFail("Expected the caret before the period, got \(caret)")
            throw Failure.invalidMeasurement
        }
        entry.typeText(" here")
        let inserted = expectation(for: NSPredicate(format: "value == %@", "reply here."), evaluatedWith: entry)
        wait(for: [inserted], timeout: 5)
        XCTAssertEqual(try selection(), NSRange(location: 10, length: 0))
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        return tile
    }

    @MainActor func testClosingWhileDictatingKeepsThePreviewAndPhoto() throws {
        let app = home(["-fixture-voice", "-fixture-new-attachments", "-fixture-new-typing"])
        let entry = open(app)
        let tile = try prepareDictation(app, entry: entry)
        app.buttons["voice"].tap()
        let speech = app.staticTexts["dictation-words"]
        let preview = "reply here yes, switch them, and make the timing match the desktop."
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: preview, timeout: 8))
        XCTAssertTrue(app.buttons["dictation-done"].isHittable && tile.exists)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        close(app)
        let saved = app.buttons.matching(NSPredicate(format: "label == %@ AND value == %@", "New Workspace", preview))
        XCTAssertTrue(saved.firstMatch.waitForExistence(timeout: 5))
        try checkEditor(app, open(app), preview)
        XCTAssertTrue(tile.exists)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        XCTAssertFalse(app.buttons["dictation-cancel"].exists)
    }

    @MainActor func testInlineDictationAtTheCaretWithAPhoto() throws {
        let app = home(["-fixture-voice", "-fixture-new-attachments", "-fixture-new-typing"])
        let mic = app.buttons["home-voice"]
        XCTAssertTrue(mic.waitForExistence(timeout: 10))
        mic.tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        let speech = composer.staticTexts["dictation-words"]
        let cancel = composer.buttons["dictation-cancel"], done = composer.buttons["dictation-done"]
        let phrase = "Yes, switch them, and make the timing match the desktop"
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: phrase, timeout: 8))
        cancel.tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertEqual(entry.value as? String, "")
        let tile = try prepareDictation(app, entry: entry)
        let send = app.buttons["create-workspace"]
        let preview = "reply here yes, switch them, and make the timing match the desktop."

        func checkSpeech(_ words: String, shot: String) {
            XCTAssertTrue(speech.waitForExistence(timeout: 5))
            XCTAssertTrue(speech.wait(for: \.label, toEqual: words, timeout: 8))
            XCTAssertFalse(app.descendants(matching: .any)["voice-transcript"].firstMatch.exists)
            XCTAssertTrue(composer.descendants(matching: .any)["composer-tile"].firstMatch.exists)
            XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
            XCTAssertTrue(composer.staticTexts["dictation-time"].exists)
            XCTAssertFalse(send.exists)
            for button in [cancel, done] {
                XCTAssertTrue(button.isHittable)
                XCTAssertGreaterThanOrEqual(button.frame.width, 44)
                XCTAssertGreaterThanOrEqual(button.frame.height, 44)
            }
            shoot(app, shot, settled: composer)
        }

        app.buttons["voice"].tap()
        checkSpeech(preview, shot: "new-inline-speaking")
        XCTAssertLessThan(speech.frame.maxY, cancel.frame.minY)
        cancel.tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertEqual(entry.value as? String, "reply here.")
        XCTAssertTrue(tile.exists)
        app.buttons["voice"].tap()
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: preview, timeout: 8))
        done.tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertEqual(entry.value as? String, preview)
        XCTAssertTrue(send.isEnabled && tile.exists)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        entry.typeText(" today")
        let saved = "reply here yes, switch them, and make the timing match the desktop today."
        XCTAssertEqual(entry.value as? String, saved)
        close(app)
        XCTAssertEqual(app.buttons["New Workspace"].value as? String, saved)
        app.terminate()
        app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        app.launchForTest()
        let menu = app.buttons["home-plus-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Continue draft"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["New Workspace"].value as? String, saved)
        menu.tap()
        app.buttons["Dictate a new workspace"].tap()
        checkSpeech(saved + " " + phrase, shot: "new-inline-speaking-largest")
        cancel.tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        try checkEditor(app, entry, saved)
        XCTAssertTrue(tile.exists)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        entry.typeText(" More")
        XCTAssertEqual(entry.value as? String, saved + " More")
    }

    @MainActor private func chooseProject(_ app: XCUIApplication) {
        app.buttons["repository-chip"].tap()
        let project = app.buttons["repo-example/project"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
    }

    @MainActor private func close(_ app: XCUIApplication) {
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
    }

    @MainActor private func row(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5), name)
        return item
    }

    @MainActor private func expectSent(_ words: String, in app: XCUIApplication) {
        let message = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label == %@", "You said: " + words)).firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 15))
    }

    @MainActor func testSessionEffortStaysOpenAndReopensWithLatestChoice() {
        let app = home()
        _ = open(app)
        chooseProject(app)
        let options = app.buttons["session-options"]
        options.tap()
        row(app, "Model").tap()
        row(app, "Effort").tap()
        let high = row(app, "High"), low = row(app, "Low")
        high.tap()
        XCTAssertTrue(high.wait(for: \.isSelected, toEqual: true, timeout: 5))
        low.tap()
        XCTAssertTrue(low.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertFalse(high.isSelected)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.28)).tap()
        XCTAssertTrue(low.waitForNonExistence(timeout: 5))
        options.tap()
        let model = row(app, "Model")
        XCTAssertTrue(model.label.contains("Low"))
        model.tap()
        row(app, "Effort").tap()
        XCTAssertTrue(row(app, "Low").isSelected)
        XCTAssertFalse(row(app, "High").isSelected)
    }

    @MainActor func testProjectAndModelBeforeSending() {
        let app = home()
        let entry = open(app)
        XCTAssertTrue(app.navigationBars["New session"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(entry.value(forKey: "hasKeyboardFocus") as? Bool == true)
        let words = "make the empty state one short line"
        entry.typeText(words)
        XCTAssertEqual(entry.value as? String, words)
        let send = app.buttons["create-workspace"]
        XCTAssertFalse(send.isEnabled)
        XCTAssertEqual(app.buttons["repository-chip"].label, "Choose project")
        shoot(app, "new-choose-project")
        chooseProject(app)
        XCTAssertEqual(entry.value as? String, words)
        XCTAssertTrue(send.isEnabled)
        shoot(app, "new-ready", settled: send)
        app.buttons["session-options"].tap()
        XCTAssertTrue(row(app, "Project").label.contains("project"))
        XCTAssertTrue(row(app, "Start from").label.contains("trunk"))
        let model = row(app, "Model")
        XCTAssertTrue(model.label.contains("Opus 5.5"))
        shoot(app, "new-options")
        model.tap()
        XCTAssertTrue(row(app, "Other agents").isHittable)
        XCTAssertFalse(app.buttons["Mode"].exists || app.buttons["Plan"].exists || app.buttons["Full access"].exists)
        shoot(app, "new-model")
        row(app, "Effort").tap()
        row(app, "High").tap()
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.28)).tap()
        XCTAssertEqual(entry.value as? String, words)
        close(app)
        XCTAssertEqual(app.buttons["New Workspace"].value as? String, words)
        app.terminate()
        app.launchForTest()
        XCTAssertEqual(open(app).value as? String, words)
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        app.buttons["session-options"].tap()
        XCTAssertTrue(row(app, "Model").label.contains("High"))
        row(app, "Start from").tap()
        let branch = app.buttons["branch-release/2.0"]
        XCTAssertTrue(branch.waitForExistence(timeout: 5))
        branch.tap()
        XCTAssertTrue(app.buttons["session-options"].label.contains("release/2.0"))
        XCTAssertEqual(entry.value as? String, words)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        expectSent(words, in: app)
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let empty = open(app)
        XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
        XCTAssertFalse(send.isEnabled)
        XCTAssertTrue(app.buttons["session-options"].label.contains("release/2.0"))
        XCTAssertTrue(app.buttons["session-options"].label.contains("High"))
        shoot(app, "new-empty", settled: empty)
    }

    @MainActor func testChangeModelAndAgentFromHome() {
        let app = home()
        _ = open(app)
        chooseProject(app)
        let options = app.buttons["session-options"]
        options.tap()
        row(app, "Model").tap()
        row(app, "Sonnet 5.5").tap()
        XCTAssertTrue(options.label.contains("Sonnet 5.5"))
        options.tap()
        row(app, "Model").tap()
        row(app, "Other agents").tap()
        row(app, "Codex").tap()
        XCTAssertTrue(options.label.contains("Codex") && options.label.contains("GPT-5.5"))
        close(app)
        app.terminate()
        app.launchForTest()
        let field = open(app)
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertTrue(options.label.contains("Codex") && options.label.contains("GPT-5.5"))
        field.typeText("check the selected agent")
        app.buttons["create-workspace"].tap()
        expectSent("check the selected agent", in: app)
    }

    @MainActor func testUnavailableAgentNeedsAnExplicitReplacement() {
        let app = home(["-fixture-new-provider-gone"])
        let field = open(app)
        chooseProject(app)
        field.tap()
        field.typeText("keep my choice")
        let options = app.buttons["session-options"]
        options.tap()
        row(app, "Model").tap()
        row(app, "Other agents").tap()
        row(app, "Codex").tap()
        XCTAssertTrue(options.label.contains("Codex"))
        let send = app.buttons["create-workspace"]
        send.tap()
        let pick = app.buttons["Pick another"]
        XCTAssertTrue(pick.waitForExistence(timeout: 15))
        let card = app.buttons["pending-card"]
        XCTAssertEqual(card.label, "keep my choice, Codex isn’t set up for Example organization.")
        XCTAssertEqual(app.buttons.matching(identifier: "pending-card").count, 1)
        XCTAssertFalse(app.staticTexts["Waiting for a model"].exists)
        XCTAssertFalse(send.exists)
        XCTAssertFalse(app.buttons["retry-create"].exists)
        shoot(app, "new-unavailable-agent", settled: pick)
        pick.tap()
        row(app, "Claude Code").tap()
        let check = app.buttons["retry-create"]
        XCTAssertTrue(check.waitForExistence(timeout: 5))
        XCTAssertTrue(check.isEnabled)
        XCTAssertTrue(card.label.contains("keep my choice"))
        XCTAssertFalse(app.staticTexts["Claude Code"].exists, "The sliders name the agent, the card doesn’t")
        XCTAssertFalse(pick.exists)
        XCTAssertFalse(card.label.contains("Codex") || card.label.contains("branch"))
        XCTAssertFalse(app.buttons["session-title"].exists)
        shoot(app, "after-agent-selected", settled: check)
        check.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        expectSent("keep my choice", in: app)
    }

    @MainActor func testTransferredPromptStaysGoneAcrossTwoRelaunches() throws {
        let app = home(["-fixture-new-transfer"])
        let field = open(app)
        chooseProject(app)
        field.tap()
        field.typeText("send this once")
        app.buttons["create-workspace"].tap()
        let report = app.staticTexts["new-session-transfer"]
        let done = app.staticTexts.matching(NSPredicate(format: "identifier == %@ AND label BEGINSWITH %@",
            "new-session-transfer", "completed ")).firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 15))
        let parts = done.label.split(separator: " ")
        XCTAssertEqual(parts.count, 3)
        let original = try XCTUnwrap(parts.dropFirst().first)
        XCTAssertNotNil(UUID(uuidString: String(original)))
        XCTAssertEqual(done.label, "completed \(original) \(original)")
        for _ in 0..<2 {
            app.terminate()
            app.launchForTest()
            XCTAssertTrue(report.waitForExistence(timeout: 10))
            XCTAssertEqual(report.label, "completed \(original) \(original)")
            XCTAssertFalse(app.buttons["Continue draft"].exists)
            let empty = open(app)
            XCTAssertTrue(app.buttons["session-options"].waitForExistence(timeout: 5))
            XCTAssertEqual(empty.value as? String, "")
            XCTAssertFalse(app.buttons["create-workspace"].isEnabled)
            close(app)
            XCTAssertEqual(report.label, "completed \(original) \(original)")
        }
    }

    @MainActor func testLongMessageExpandsAndCollapses() {
        let app = home()
        let entry = open(app)
        chooseProject(app)
        entry.tap()
        XCTAssertEqual(entry.value as? String, "")
        let words = Array(repeating: "read the file and check every line", count: 10).joined(separator: " ")
        entry.typeText(words)
        XCTAssertEqual(entry.value as? String, words)
        let expand = app.buttons["expand-new-message"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        shoot(app, "new-long", settled: expand)
        let height = entry.frame.height
        expand.tap()
        waitUntilStill(entry)
        XCTAssertGreaterThan(entry.frame.height, height)
        XCTAssertEqual(entry.value as? String, words)
        expand.tap()
        waitUntilStill(entry)
        XCTAssertEqual(entry.frame.height, height, accuracy: 1)
        XCTAssertEqual(entry.value as? String, words)
        entry.typeText(" and report the result")
        let complete = words + " and report the result"
        XCTAssertEqual(entry.value as? String, complete)
        close(app)
        XCTAssertEqual(open(app).value as? String, complete)
        app.buttons["create-workspace"].tap()
        expectSent(complete, in: app)
    }

    @MainActor func testPastePhotoPreservesWordsAndRemoval() {
        let app = home(["-fixture-new-paste", "-fixture-new-typing"])
        let field = open(app)
        chooseProject(app)
        field.press(forDuration: 1.2)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        let remove = app.buttons["composer-tile-remove"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        field.tap()
        field.typeText("keep these words")
        shoot(app, "new-pasted-photo")
        close(app)
        XCTAssertEqual(open(app).value as? String, "keep these words")
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        remove.tap()
        XCTAssertTrue(remove.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "keep these words")
        let status = app.descendants(matching: .any)["new-session-paste-status"].firstMatch
        XCTAssertTrue(field.value(forKey: "hasKeyboardFocus") as? Bool == true)
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.wait(for: \.label, toEqual: "focused 16 0 photo", timeout: 5), status.label)
        // Connecting a hardware keyboard can consume its initial shortcuts. Repeat
        // only an unchanged, idempotent step. Paste goes once and only after Copy.
        @MainActor func press(from before: String, to after: String, _ key: () -> Void) -> Bool {
            guard status.label == before else {
                XCTFail("Expected \(before) before the shortcut, got \(status.label)")
                return false
            }
            for _ in 0..<3 {
                key()
                if status.wait(for: \.label, toEqual: after, timeout: 2) { return true }
                if status.label != before { break }
            }
            XCTFail("Expected \(after), got \(status.label)")
            return false
        }
        guard press(from: "focused 16 0 photo", to: "focused 0 16 photo", {
            app.typeKey("a", modifierFlags: .command)
        }) else { return }
        guard press(from: "focused 0 16 photo", to: "focused 0 16 copied", {
            app.typeKey("c", modifierFlags: .command)
        }) else { return }
        guard press(from: "focused 0 16 copied", to: "focused 16 0 copied", {
            field.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
        }) else { return }
        app.typeKey("v", modifierFlags: .command)
        XCTAssertEqual(field.value as? String, "keep these wordskeep these words")
        XCTAssertFalse(remove.exists)
        close(app)
        XCTAssertEqual(open(app).value as? String, "keep these wordskeep these words")
        XCTAssertFalse(remove.exists)
    }

    @MainActor func testFilesAndWordsBelongToTheirOrganization() {
        let app = home(["-fixture-new-attachments"])
        let field = open(app)
        chooseProject(app)
        field.tap()
        field.typeText("keep both files")
        XCTAssertEqual(field.value as? String, "keep both files")
        for item in ["Photos", "Files"] {
            app.buttons["add-attachment"].tap()
            app.buttons[item].tap()
        }
        let remove = app.buttons.matching(identifier: "composer-tile-remove")
        XCTAssertTrue(remove.element(boundBy: 1).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(field.value as? String, "keep both files")
        // The chat's own tiles: a file says what it is, and its × stands in the middle of its height.
        let notes = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'composer-tile' AND label == 'notes'")).firstMatch
        XCTAssertEqual(notes.value as? String, "TXT, 12 bytes")
        XCTAssertEqual(app.buttons["Remove notes"].frame.midY, notes.frame.midY, accuracy: 1)
        shoot(app, "new-attachments")
        close(app)
        XCTAssertEqual(app.buttons["New Workspace"].value as? String, "keep both files")
        XCTAssertTrue(app.buttons["Continue draft"].isHittable)
        shoot(app, "new-home-draft")
        app.buttons["Organization"].tap()
        app.buttons["Empty organization"].tap()
        XCTAssertTrue(app.staticTexts["No workspaces yet"].waitForExistence(timeout: 10))
        let other = open(app)
        XCTAssertFalse(remove.firstMatch.exists)
        XCTAssertNotEqual(other.value as? String, "keep both files")
        other.tap()
        other.typeText("other words")
        close(app)
        app.buttons["Organization"].tap()
        app.buttons["Example organization"].tap()
        XCTAssertTrue(app.buttons["workspace-44444444-4444-4444-8444-444444444444"].waitForExistence(timeout: 10))
        XCTAssertEqual(open(app).value as? String, "keep both files")
        app.terminate()
        app.launchForTest()
        XCTAssertEqual(open(app).value as? String, "keep both files")
        XCTAssertTrue(remove.element(boundBy: 1).waitForExistence(timeout: 5))
        remove.firstMatch.tap()
        XCTAssertTrue(remove.element(boundBy: 1).waitForNonExistence(timeout: 5))
    }

    @MainActor func testHomeMicrophoneAndCancel() {
        let app = home(["-fixture-voice"])
        XCTAssertTrue(app.buttons["home-voice"].waitForExistence(timeout: 10))
        app.buttons["home-voice"].tap()
        let cancel = app.buttons["dictation-cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        cancel.tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        entry.typeText("typed first")
        XCTAssertEqual(entry.value as? String, "typed first")
        app.buttons["voice"].tap()
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        shoot(app, "new-speaking")
        cancel.tap()
        XCTAssertEqual(entry.value as? String, "typed first")
    }

    @MainActor func testLargestText() {
        let app = home(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let entry = open(app)
        chooseProject(app)
        entry.tap()
        let words = "make the empty state one short line"
        entry.typeText(words)
        XCTAssertEqual(entry.value as? String, words)
        let send = app.buttons["create-workspace"]
        shoot(app, "new-large-text", settled: send)
        let scale = XCUIScreen.main.screenshot().image.scale
        for control in [send, app.buttons["voice"], app.buttons["add-attachment"], app.buttons["session-options"]] {
            XCTAssertTrue(control.isHittable)
            XCTAssertGreaterThanOrEqual((control.frame.height * scale).rounded(), 44 * scale)
            XCTAssertGreaterThanOrEqual(control.frame.minY, entry.frame.maxY - 1)
        }
        close(app)
        let reopened = open(app)
        XCTAssertEqual(reopened.value as? String, words)
        reopened.typeText(" on every screen")
        let complete = words + " on every screen"
        XCTAssertEqual(reopened.value as? String, complete)
        send.tap()
        expectSent(complete, in: app)
    }
}

extension NewSessionTests {
    @MainActor func testTyping200DuringSave() throws {
        try typeDuringSave()
    }

    @MainActor func testTyping200AfterReopeningDuringSave() throws {
        try typeDuringSave(reopening: true)
    }

    @MainActor func testTyping200DuringPhotoImportAndSave() throws {
        try typeDuringSave(photo: true)
    }

    @MainActor private func typeDuringSave(reopening: Bool = false, photo: Bool = false) throws {
        let app = home(["-fixture-new-typing", "-fixture-new-attachments"])
        var entry = open(app)
        chooseProject(app)
        let prefix = reopening ? "keep these notes and " : ""
        if reopening {
            entry.tap()
            entry.typeText(prefix)
            XCTAssertEqual(entry.value as? String, prefix)
            close(app)
            entry = open(app)
            try checkEditor(app, entry, prefix)
        }

        let gate = app.buttons["new-session-write"]
        gate.tap()
        XCTAssertTrue(gate.wait(for: \.label, toEqual: "armed", timeout: 5))
        let options = app.buttons["session-options"]
        options.tap()
        row(app, "Start from").tap()
        let branch = app.buttons["branch-release/2.0"]
        XCTAssertTrue(branch.waitForExistence(timeout: 5))
        branch.tap()
        XCTAssertTrue(gate.wait(for: \.label, toEqual: "saving", timeout: 5))
        let choices = options.label
        XCTAssertTrue(choices.contains("example/project") && choices.contains("release/2.0") && choices.contains("Opus 5.5"))
        let tile = app.descendants(matching: .any)["composer-tile"].firstMatch
        if photo {
            app.buttons["add-attachment"].tap()
            app.buttons["Photos"].tap()
            XCTAssertTrue(gate.wait(for: \.label, toEqual: "importing", timeout: 5))
            XCTAssertEqual(tile.value as? String, "Being made ready")
        }

        let words = String(repeating: "read the whole file ", count: 9) + "review every change."
        XCTAssertEqual(words.count, 200)
        let complete = prefix + words
        XCTAssertTrue(entry.value(forKey: "hasKeyboardFocus") as? Bool == true)
        entry.typeText(words)
        try checkEditor(app, entry, complete)
        XCTAssertEqual(options.label, choices)
        if photo {
            XCTAssertEqual(gate.label, "importing")
            XCTAssertEqual(tile.value as? String, "Being made ready")
            gate.tap()
            XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
            XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
            try checkEditor(app, entry, complete)
        }
        XCTAssertEqual(gate.label, "saving")
        // First finish the old write alone, then let the new words and files reach disk.
        for phase in ["writing edits", "saved"] {
            gate.tap()
            XCTAssertTrue(gate.wait(for: \.label, toEqual: phase, timeout: 5))
            try checkEditor(app, entry, complete)
            XCTAssertEqual(options.label, choices)
            if photo { XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say") }
        }
        close(app)
        try checkEditor(app, open(app), complete)
        XCTAssertEqual(options.label, choices)
        if photo { XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say") }
        close(app)
        app.terminate()
        app.launchForTest()
        let restored = open(app)
        XCTAssertTrue(options.wait(for: \.label, toEqual: choices, timeout: 5))
        try checkEditor(app, restored, complete)
        if photo { XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say") }
    }

    /// Read the native selection without tapping the text view and moving the insertion point.
    @discardableResult
    @MainActor private func checkEditor(_ app: XCUIApplication, _ entry: XCUIElement, _ words: String,
                                        visibleRows: Range<Int>? = nil) throws
        -> (line: Double, height: Double, offset: Double, scrolls: Bool) {
        XCTAssertEqual(entry.value as? String, words)
        let measure = app.buttons["new-session-measure"]
        let previous = measure.label
        measure.tap()
        XCTAssertNotEqual(measure.label, previous)
        let values = measure.label.split(separator: " ").compactMap { Double($0) }
        if let visibleRows {
            // After the seven editor readings, the end caret and the top and bottom
            // of each of the six written lines, relative to the visible area.
            guard values.count == 8 + 2 * 6 else {
                XCTFail("Expected six written lines, got editor measurements \(values)")
                throw Failure.invalidMeasurement
            }
            let line = values[2]
            XCTAssertEqual(values[3], 6 * line, accuracy: 0.5)
            XCTAssertEqual(values[4], Double(visibleRows.lowerBound) * line, accuracy: 0.5)
            for (slot, row) in visibleRows.enumerated() {
                let top = values[8 + 2 * row], bottom = values[9 + 2 * row]
                XCTAssertGreaterThan(bottom, top)
                XCTAssertGreaterThanOrEqual(top, Double(slot) * line - 0.5)
                XCTAssertLessThanOrEqual(bottom, Double(slot + 1) * line + 0.5)
            }
            let last = words.hasSuffix("\n") ? 6 : 5
            let caretRow = Double(last - visibleRows.lowerBound)
            XCTAssertGreaterThan(values[7], caretRow * line)
            XCTAssertLessThan(values[7], (caretRow + 1) * line)
        } else if values.count != 7 {
            throw Failure.invalidMeasurement
        }
        XCTAssertEqual(values[0], Double(words.utf16.count))
        XCTAssertEqual(values[1], 0)
        XCTAssertTrue(entry.value(forKey: "hasKeyboardFocus") as? Bool == true)
        return (values[2], values[3], values[4], values[5] == 1)
    }

    private enum Failure: Error { case invalidMeasurement }

    @MainActor func testSixFullLinesAndTrailingReturn() throws {
        let app = home(["-fixture-new-typing"])
        let entry = open(app)
        chooseProject(app)
        entry.tap()
        let key = app.keyboards.buttons.matching(NSPredicate(format: "identifier == 'Return' OR label ==[c] 'return'"))
            .firstMatch
        XCTAssertTrue(key.waitForExistence(timeout: 5))
        let lines = ["Check the page heading", "Keep the spacing even", "Align the pictures",
                     "Group the links by topic", "Highlight the changes", "Review the typography"]
        for (index, line) in lines.enumerated() {
            if index > 0 { key.tap() }
            entry.typeText(line)
        }
        let words = lines.joined(separator: "\n")
        let expand = app.buttons["expand-new-message"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        shoot(app, "new-six-full-lines", settled: expand)
        let full = try checkEditor(app, entry, words, visibleRows: 0..<6)
        XCTAssertFalse(full.scrolls)

        key.tap()
        let trailing = words + "\n"
        shoot(app, "new-six-trailing-return", settled: expand)
        let bottom = try checkEditor(app, entry, trailing, visibleRows: 1..<6)
        XCTAssertTrue(bottom.scrolls)
        XCTAssertEqual(bottom.height, full.height, accuracy: 0.5)
        entry.swipeDown()
        let top = try checkEditor(app, entry, trailing, visibleRows: 0..<6)
        XCTAssertTrue(top.scrolls)
        XCTAssertEqual(top.height, full.height, accuracy: 0.5)
        close(app)
    }

    @MainActor func testSixLinesScrollAndExpand() throws {
        try checkScrolling(largest: false)
    }

    @MainActor func testLargestTextScrollsAndExpands() throws {
        try checkScrolling(largest: true)
    }

    @MainActor private func checkScrolling(largest: Bool) throws {
        let size = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        let app = home(["-fixture-new-typing"] + (largest ? size : []))
        let entry = open(app)
        chooseProject(app)
        entry.tap()
        let words = String(repeating: "interoperability", count: 20)
        entry.typeText(words)
        let expand = app.buttons["expand-new-message"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        let collapsed = try checkEditor(app, entry, words)
        if largest { XCTAssertGreaterThan(collapsed.line, 24) }
        else { XCTAssertEqual(collapsed.height, 6 * collapsed.line, accuracy: 0.5) }
        XCTAssertLessThanOrEqual(collapsed.height, 6 * collapsed.line + 0.5)
        XCTAssertTrue(collapsed.scrolls)
        XCTAssertGreaterThan(collapsed.offset, 0)
        let title = app.descendants(matching: .any)["new-session-title"].firstMatch
        let dismiss = app.buttons["close-new-session"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        let header = title.frame
        let closeFrame = dismiss.frame
        for step in 0...2 {
            let expanded = step == 1
            XCTAssertEqual(title.label, "New session")
            XCTAssertEqual(title.frame, header)
            XCTAssertTrue(app.frame.contains(header))
            XCTAssertLessThanOrEqual(header.height, 26)
            XCTAssertTrue(dismiss.isHittable && expand.isHittable)
            XCTAssertEqual(dismiss.frame, closeFrame)
            XCTAssertTrue(app.frame.contains(closeFrame))
            XCTAssertLessThanOrEqual(dismiss.frame.maxY, entry.frame.minY)
            XCTAssertEqual(expand.label, expanded ? "Collapse message" : "Expand message")
            let current = try checkEditor(app, entry, words)
            if expanded {
                XCTAssertGreaterThan(current.height, collapsed.height)
                shoot(app, largest ? "new-largest-expanded" : "new-six-expanded", settled: expand)
            } else {
                XCTAssertEqual(current.height, collapsed.height, accuracy: 0.5)
                if step == 2 { break }
                shoot(app, largest ? "new-largest-long" : "new-six-lines", settled: expand)
                entry.swipeDown()
                XCTAssertLessThan(try checkEditor(app, entry, words).offset, collapsed.offset)
            }
            expand.tap()
            waitUntilStill(entry)
        }

        // The toolbar reports the glass face. Tap one point inside each edge of the
        // 44 pt target in screen coordinates so every tap must actually reach Close.
        let edge: CGFloat = 44 / 2 - 1
        let offsets = [CGVector(dx: -edge, dy: 0), CGVector(dx: edge, dy: 0),
                       CGVector(dx: 0, dy: -edge), CGVector(dx: 0, dy: edge)]
        for offset in offsets {
            if offset.dy != 0 {
                expand.tap()
                XCTAssertTrue(expand.wait(for: \.label, toEqual: "Collapse message", timeout: 5))
            }
            XCTAssertTrue(dismiss.isHittable)
            XCTAssertEqual(dismiss.frame, closeFrame)
            let point = CGVector(dx: closeFrame.midX - app.frame.minX + offset.dx,
                                 dy: closeFrame.midY - app.frame.minY + offset.dy)
            app.coordinate(withNormalizedOffset: .zero).withOffset(point).tap()
            guard dismiss.waitForNonExistence(timeout: 5) else {
                return XCTFail("Close missed at offset (\(offset.dx), \(offset.dy))")
            }
            XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 5))
            let reopened = open(app)
            try checkEditor(app, reopened, words)
            XCTAssertTrue(expand.wait(for: \.label, toEqual: "Expand message", timeout: 5))
        }
        close(app)
    }
}

extension NewSessionTests {
    @MainActor private func begin(_ app: XCUIApplication, words: String, photo: Bool = false, hold: Bool = false) {
        let field = open(app)
        if app.buttons["repository-chip"].exists { chooseProject(app) }
        if !words.isEmpty {
            field.tap()
            field.typeText(words)
            let complete = NSPredicate(format: "identifier == 'workspace-draft' AND value == %@", words)
            XCTAssertTrue(app.descendants(matching: .any).matching(complete).firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(field.value as? String, words)
        }
        let send = app.buttons["create-workspace"]
        if photo {
            app.buttons["add-attachment"].tap()
            app.buttons["Photos"].tap()
            XCTAssertTrue(app.buttons["composer-tile-remove"].waitForExistence(timeout: 5))
        }
        if words.isEmpty && !photo { XCTAssertFalse(send.isEnabled) }
        else { XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5)) }
        if hold {
            send.press(forDuration: 1)
            let create = app.buttons["Create without sending"]
            XCTAssertTrue(create.waitForExistence(timeout: 5))
            shoot(app, words.isEmpty ? "after-hold-empty" : "after-hold-draft")
            create.tap()
        } else { send.tap() }
    }

    @MainActor func testHeldUploadKeepsTypingAndSelectionThroughReleaseAndRelaunch() throws {
        let app = home(["-fixture-new-attachments", "-fixture-start-upload"])
        begin(app, words: "Check this photo", photo: true)
        let gate = app.buttons["start-upload"]
        XCTAssertTrue(gate.wait(for: \.label, toEqual: "held", timeout: 15))
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        let entry = app.textViews["composer-text"]
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        let measure = app.buttons["start-selection"]
        let words = String(repeating: "read the whole file ", count: 9) + "review every change."
        XCTAssertEqual(words.count, 200)
        entry.typeText(words)
        XCTAssertEqual(gate.label, "held")
        for reading in 1...2 {
            XCTAssertEqual(entry.value as? String, words)
            XCTAssertTrue(entry.value(forKey: "hasKeyboardFocus") as? Bool == true)
            measure.tap()
            XCTAssertTrue(measure.wait(for: \.label, toEqual: "\(reading) 200 0 200 200 true", timeout: 5))
            shoot(app, reading == 1 ? "after-photo-held" : "after-photo-sent")
            if reading == 1 {
                gate.tap()
                XCTAssertTrue(gate.wait(for: \.label, toEqual: "released", timeout: 5))
                expectSent("Check this photo", in: app)
            }
        }
        let saved = try XCTUnwrap(measure.value as? String)
        let id = String(saved.prefix(36))
        XCTAssertNotNil(UUID(uuidString: id))
        XCTAssertEqual(saved, id + " " + words)
        app.terminate()
        app.launchForTest()
        XCTAssertTrue(measure.waitForExistence(timeout: 10))
        XCTAssertEqual(measure.value as? String, saved)
        XCTAssertNotEqual(app.buttons["New Workspace"].value as? String, words)
        shoot(app, "after-photo-restored")
    }

    @MainActor private func checkFirstMessageNotice(_ app: XCUIApplication) {
        let notice = app.staticTexts.matching(identifier: "skipped-submodules")
        XCTAssertTrue(notice.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(notice.count, 1)
        XCTAssertEqual(notice.firstMatch.label, "Skipped 2 submodules it can’t read")
        let first = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label == 'You said: Read this project'")).firstMatch
        // 10 inside the bubble, then as far as between any two things in the chat.
        XCTAssertGreaterThanOrEqual(notice.firstMatch.frame.minY, first.frame.maxY + 20)
    }

    @MainActor func testEmptyStartReopenedBeforeFirstSendKeepsNotice() {
        let app = home(["-fixture-create-notice"])
        begin(app, words: "", hold: true)
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let row = app.buttons["workspace-99999999-aaaa-4999-8999-000000000001"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        let field = app.textViews["composer-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Read this project")
        app.buttons["composer-send"].tap()
        expectSent("Read this project", in: app)
        let lines = app.staticTexts.matching(identifier: "skipped-submodules")
        XCTAssertTrue(lines.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(lines.count, 1)
        checkFirstMessageNotice(app)
        shoot(app, "after-reopened-notice", settled: lines.firstMatch)
    }

    @MainActor func testEmptyAndDraftOnlyStartsDoNotQueue() {
        for words in ["", "Leave this here"] {
            let app = home(["-fixture-new-attachments", "-fixture-slow-create"])
            begin(app, words: words, photo: !words.isEmpty, hold: true)
            let pill = app.descendants(matching: .any)["creating-pill"].firstMatch
            XCTAssertTrue(pill.waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["pending-card"].exists)
            XCTAssertFalse(app.staticTexts["message-text"].exists)
            if !words.isEmpty {
                XCTAssertEqual(app.textViews["pending-composer"].value as? String, words)
                XCTAssertTrue(app.buttons["composer-tile-remove"].exists)
            }
            shoot(app, words.isEmpty ? "after-empty" : "after-draft-only")
            app.terminate()
        }
    }

    @MainActor func testEmptyDeniedStartKeepsCheckWhilePreparing() {
        let app = home(["-fixture-start-denied"])
        begin(app, words: "", hold: true)
        let check = app.buttons["retry-create"]
        XCTAssertTrue(check.waitForExistence(timeout: 10))
        XCTAssertTrue(check.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        check.tap()
        XCTAssertTrue(app.staticTexts["Preparing the Cloud Computer…"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons.matching(identifier: "retry-create").count, 1)
        XCTAssertTrue(check.isEnabled)
        XCTAssertFalse(app.buttons["pending-card"].exists)
    }

    @MainActor func testDeniedStartRequiresCheckAfterOfflineRelaunch() {
        let app = home(["-fixture-start-denied"])
        begin(app, words: "Wait for my check")
        let check = app.buttons["retry-create"]
        XCTAssertTrue(check.waitForExistence(timeout: 10))
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-opening-reconnect"]
        app.launchForTest()
        let start = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        XCTAssertTrue(check.waitForExistence(timeout: 5))
        XCTAssertFalse(check.isEnabled)
        shoot(app, "after-denial-offline")
        app.buttons["opening-event"].tap()
        XCTAssertTrue(check.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertFalse(app.buttons["session-title"].exists)
        shoot(app, "after-denial-reconnected")
        check.tap()
        expectSent("Wait for my check", in: app)
    }

    @MainActor func testNewPictureBeforeReconnectingIsOfferedOnSecondVisit() {
        let app = home(["-fixture-opening-reconnect"])
        begin(app, words: "One")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "One, Waiting for connection", timeout: 5))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let start = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        app.terminate()
        // Put a new picture on the clipboard before reopening the waiting session.
        app.launchArguments.append("-fixture-new-paste")
        app.launchForTest()
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "One, Waiting for connection", timeout: 5))
        app.buttons["opening-event"].tap()
        expectSent("One", in: app)
        let paste = app.descendants(matching: .any)["Paste"].firstMatch
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 5))
        XCTAssertFalse(paste.exists)
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let row = app.buttons["workspace-99999999-aaaa-4999-8999-000000000001"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        expectSent("One", in: app)
        XCTAssertTrue(paste.waitForExistence(timeout: 10))
        XCTAssertTrue(paste.isHittable)
    }

    @MainActor func testOfflineStartsAndOrderedFollowUpsSurviveRelaunch() {
        let app = home(["-fixture-opening-reconnect", "-fixture-new-paste"])
        begin(app, words: "One")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertTrue(card.label.contains("Waiting for connection"))
        XCTAssertEqual(card.label, "One, Waiting for connection")
        XCTAssertFalse(app.descendants(matching: .any)["Paste"].firstMatch.exists)
        app.buttons["pending-composer"].tap()
        app.textViews["pending-composer"].typeText("Next")
        app.buttons["send"].tap()
        XCTAssertTrue(card.label.hasPrefix("One, Next, "))
        XCTAssertEqual(card.label, "One, Next, Waiting for connection")
        shoot(app, "after-offline")
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        begin(app, words: "Two")
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertTrue(card.label.hasPrefix("Two, "))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let starts = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'"))
        XCTAssertTrue(starts.element(boundBy: 1).waitForExistence(timeout: 5))
        XCTAssertEqual(starts.count, 2)
        let first = starts.element(boundBy: 1).identifier
        shoot(app, "after-two-starts")
        app.terminate()
        app.launchArguments.removeAll { $0 == "-fixture-new-paste" }
        app.launchForTest()
        XCTAssertTrue(app.buttons[first].waitForExistence(timeout: 10))
        app.buttons[first].tap()
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        XCTAssertTrue(card.label.hasPrefix("One, Next, Waiting for connection"))
        shoot(app, "after-offline-restored")
        app.buttons["opening-event"].tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 20))
        expectSent("One", in: app)
        XCTAssertFalse(app.descendants(matching: .any)["Paste"].firstMatch.exists)
        let composer = app.buttons["composer-field"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        shoot(app, "after-offline-delivered", settled: composer)
        XCTAssertFalse(app.descendants(matching: .any)["Paste"].firstMatch.exists)
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        for number in 1...2 {
            let row = app.buttons["workspace-99999999-aaaa-4999-8999-00000000000\(number)"]
            XCTAssertTrue(row.waitForExistence(timeout: 20))
        }
        XCTAssertEqual(starts.count, 0)
        shoot(app, "after-reconnected")
    }

    @MainActor func testUncertainStartShowsTheWholeMessageAndRetryAtLargestText() throws {
        let app = home(["-fixture-create-unreachable", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let words = "Plan the next change"
        begin(app, words: words)
        let card = app.buttons["pending-card"]
        let retry = app.buttons["retry-create"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: words + ", Not sure if it was made", timeout: 10))
        XCTAssertTrue(retry.wait(for: \.label, toEqual: "Check again", timeout: 5))
        XCTAssertTrue(card.isHittable && retry.isHittable && retry.isEnabled)
        XCTAssertGreaterThanOrEqual(retry.frame.height, 44)
        XCTAssertGreaterThanOrEqual(retry.frame.minY, card.frame.maxY)
        XCTAssertLessThanOrEqual(retry.frame.maxY, app.buttons["pending-composer"].frame.minY)
        shoot(app, "after-retry-largest", settled: retry)
        // The button's combined label still contains every word when its preview is truncated.
        try app.performAccessibilityAudit(for: .textClipped)
        retry.tap()
        expectSent(words, in: app)
        XCTAssertFalse(card.exists || retry.exists)
    }

    @MainActor private func checkWaitingGap(_ app: XCUIApplication, card: XCUIElement) {
        let field = app.buttons["pending-composer"]
        XCTAssertTrue(field.isHittable && card.isHittable)
        XCTAssertGreaterThanOrEqual(field.frame.height, 44)
        // The closed field centers its touch target in a row at least 48 points high.
        let top = field.frame.midY - max(48, field.frame.height) / 2
        XCTAssertEqual(top - card.frame.maxY, 8, accuracy: 1)
    }

    @MainActor func testCreatingAtLargestTextKeepsTheCardAboveTheField() {
        let app = home(["-fixture-slow-create", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        begin(app, words: "Read this project")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, Creating the workspace…", timeout: 10))
        checkWaitingGap(app, card: card)
        XCTAssertLessThan(app.buttons["pending-composer"].frame.height, 80, "The hint takes one line, as in the chat")
        shoot(app, "after-creating-largest", settled: card)
    }

    @MainActor func testPreparingSlowAndUnreadableSubmodules() {
        for option in ["-fixture-create-preparing", "-fixture-create-notice", "-fixture-slow-create"] {
            let app = home(option == "-fixture-create-notice" ? [option, "-fixture-complete-first-turn"] : [option])
            begin(app, words: "Read this project")
            let card = app.buttons["pending-card"]
            switch option {
            case "-fixture-create-notice":
                expectSent("Read this project", in: app)
                let lines = app.staticTexts.matching(identifier: "skipped-submodules")
                XCTAssertTrue(lines.firstMatch.waitForExistence(timeout: 5))
                XCTAssertEqual(lines.count, 1)
                XCTAssertEqual(lines.firstMatch.label, "Skipped 2 submodules it can’t read")
                XCTAssertFalse(app.staticTexts["legacy notice"].exists)
                XCTAssertFalse(card.exists)
                checkFirstMessageNotice(app)
                shoot(app, "after-skipped-submodules", settled: lines.firstMatch)
                if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
                let field = app.textViews["composer-text"]
                XCTAssertTrue(field.waitForExistence(timeout: 5))
                field.tap()
                field.typeText("Check the build")
                app.buttons["composer-send"].tap()
                expectSent("Check the build", in: app)
                checkFirstMessageNotice(app)
                let second = app.descendants(matching: .any).matching(NSPredicate(
                    format: "identifier == 'message-text' AND label == 'You said: Check the build'")).firstMatch
                XCTAssertLessThanOrEqual(lines.firstMatch.frame.maxY, second.frame.minY)
                shoot(app, "after-notice-follow-up", settled: second)
            case "-fixture-create-preparing":
                XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, Preparing the Cloud Computer…", timeout: 10))
                shoot(app, "after-preparing")
            default:
                XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, Creating the workspace…", timeout: 10))
                XCTAssertTrue(app.buttons["stop"].isHittable)
                shoot(app, "after-creating")
                // As in the chat that takes its place: only a field where nothing was sent yet has a grey one.
                XCTAssertGreaterThan(app.buttons["add-attachment"].middleGreys().ink, 200)
                XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, It takes longer than usual…", timeout: 95))
                XCTAssertFalse(app.buttons["retry-create"].exists)
                XCTAssertTrue(app.buttons["stop"].isHittable)
                checkWaitingGap(app, card: card)
                shoot(app, "after-long-wait")
                app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
                let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
                XCTAssertTrue(row.waitForExistence(timeout: 5))
                row.tap()
                XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, It takes longer than usual…", timeout: 5))
                app.terminate()
                app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
                app.launchForTest()
                XCTAssertTrue(row.waitForExistence(timeout: 10))
                row.tap()
                XCTAssertTrue(card.wait(for: \.label, toEqual: "Read this project, It takes longer than usual…", timeout: 5))
                XCTAssertTrue(card.isHittable)
                checkWaitingGap(app, card: card)
                shoot(app, "after-long-wait-largest", settled: card)
            }
            app.terminate()
        }
    }
}

extension NewSessionTests {
    @MainActor private func checkPendingActions(_ app: XCUIApplication, _ left: String, _ right: String,
                                                sendEnabled: Bool = true, line: UInt = #line) {
        for id in ["voice", "stop", "send"] {
            let button = app.buttons[id]
            guard id == left || id == right else {
                XCTAssertFalse(button.exists, id, line: line)
                continue
            }
            XCTAssertTrue(button.waitForExistence(timeout: 5), id, line: line)
            let enabled = id != "send" || sendEnabled
            XCTAssertEqual(button.isEnabled, enabled, id, line: line)
            if enabled { XCTAssertTrue(button.isHittable, id, line: line) }
            XCTAssertGreaterThanOrEqual(button.frame.width, 44, id, line: line)
            XCTAssertGreaterThanOrEqual(button.frame.height, 44, id, line: line)
        }
        XCTAssertLessThanOrEqual(app.buttons[left].frame.maxX, app.buttons[right].frame.minX, line: line)
    }

    @MainActor func testWaitingSpeechKeepsPhotoAndWordsOutOfTheQueue() {
        let app = home(["-fixture-opening-reconnect", "-fixture-voice", "-fixture-new-attachments"])
        begin(app, words: "First")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        app.buttons["pending-composer"].tap()
        let field = app.textViews["pending-composer"]
        field.typeText("reply")
        app.buttons["add-attachment"].tap()
        app.buttons["Photos"].tap()
        let tile = app.descendants(matching: .any)["composer-tile"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["send"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        checkPendingActions(app, "voice", "send")
        let preview = "reply yes, switch them, and make the timing match the desktop"
        for action in ["dictation-cancel", "dictation-done"] {
            app.buttons["voice"].tap()
            let speech = app.staticTexts["dictation-words"]
            XCTAssertTrue(speech.waitForExistence(timeout: 5))
            XCTAssertTrue(speech.wait(for: \.label, toEqual: preview, timeout: 8))
            XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
            XCTAssertFalse(app.buttons["send"].exists)
            if action == "dictation-done" { shoot(app, "after-dictation", settled: speech) }
            app.buttons[action].tap()
            let text = action == "dictation-cancel" ? "reply" : preview
            let restored = expectation(for: NSPredicate(format: "value == %@", text), evaluatedWith: field)
            wait(for: [restored], timeout: 5)
            XCTAssertEqual(card.label, "First, Waiting for connection")
        }
        app.buttons["voice"].tap()
        let speech = app.staticTexts["dictation-words"]
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        let kept = preview + " yes, switch them, and make the timing match the desktop"
        XCTAssertTrue(speech.wait(for: \.label, toEqual: kept, timeout: 8))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, kept)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        app.terminate()
        app.launchForTest()
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, kept)
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        XCTAssertEqual(card.label, "First, Waiting for connection")
        checkPendingActions(app, "voice", "send")
        shoot(app, "after-dictation-restored", settled: field)
    }
}

extension NewSessionTests {
    @MainActor func testFirstMessageMovesIntoRunningSession() {
        let app = home(["-fixture-working-after-send", "-fixture-stop-pending"])
        begin(app, words: "Check this project")
        expectSent("Check this project", in: app)
        let running = app.descendants(matching: .any)["session-live"].firstMatch
        XCTAssertTrue(running.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["queue-card"].exists || app.buttons["pending-card"].exists)
        XCTAssertTrue(app.buttons["session-title"].exists)
        let activity = running.label
        XCTAssertTrue(activity.hasPrefix("Thinking") && activity.contains("second"), activity)
        XCTAssertFalse(activity.contains("hour"), activity)
        shoot(app, "after-agent-started", settled: running)
    }

    @MainActor func testShortFollowUpWhileCreatingAndTwoStartsOnHome() {
        let app = home(["-fixture-slow-create"])
        begin(app, words: "Check this project")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        let more = app.buttons["More"]
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        more.tap()
        XCTAssertTrue(app.buttons["In-between messages"].waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).tap()
        app.buttons["pending-composer"].tap()
        let entry = app.textViews["pending-composer"]
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        checkPendingActions(app, "voice", "stop")
        entry.typeText("T")
        checkPendingActions(app, "stop", "send")
        shoot(app, "after-first-letter", settled: entry)
        entry.typeText(XCUIKeyboardKey.delete.rawValue)
        checkPendingActions(app, "voice", "stop")
        entry.typeText("Then run tests")
        XCTAssertEqual(entry.value as? String, "Then run tests")
        XCTAssertTrue(app.buttons["stop"].isHittable && app.buttons["send"].isHittable)
        checkPendingActions(app, "stop", "send")
        shoot(app, "after-typing-follow-up", settled: entry)
        app.buttons["send"].tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "Check this project, Then run tests, Creating the workspace…", timeout: 5))
        checkPendingActions(app, "voice", "stop")
        shoot(app, "after-short-follow-up", settled: card)
        let back = app.navigationBars.firstMatch.buttons.element(boundBy: 0)
        back.tap()
        let starts = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'"))
        XCTAssertTrue(starts.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(starts.count, 1)
        shoot(app, "after-first-on-home", settled: starts.firstMatch)
        begin(app, words: "A second project")
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        back.tap()
        XCTAssertTrue(starts.element(boundBy: 1).waitForExistence(timeout: 5))
        XCTAssertEqual(starts.count, 2)
        shoot(app, "after-both-on-home", settled: starts.firstMatch)
    }
}

extension NewSessionTests {
    @MainActor func testStopDuringPreparationAndCreateAgain() {
        let app = home(["-fixture-create-preparing", "-fixture-voice", "-fixture-new-attachments"])
        begin(app, words: "First")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Preparing the Cloud Computer…", timeout: 10))
        checkPendingActions(app, "voice", "stop")
        app.buttons["add-attachment"].tap()
        app.buttons["Photos"].tap()
        let tile = app.descendants(matching: .any)["composer-tile"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["send"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        checkPendingActions(app, "stop", "send")
        shoot(app, "after-photo-follow-up", settled: tile)
        app.buttons["composer-tile-remove"].tap()
        XCTAssertTrue(tile.waitForNonExistence(timeout: 5))
        checkPendingActions(app, "voice", "stop")
        app.buttons["pending-composer"].tap()
        app.textViews["pending-composer"].typeText("Later")
        let stop = app.buttons["stop"]
        XCTAssertTrue(stop.isHittable)
        XCTAssertGreaterThanOrEqual(stop.frame.width, 44)
        XCTAssertGreaterThanOrEqual(stop.frame.height, 44)
        checkPendingActions(app, "stop", "send")
        XCTAssertLessThan(stop.frame.midX, app.buttons["send"].frame.midX)
        shoot(app, "after-stop-beside-send")
        app.buttons["stop"].tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Stopped, nothing was made", timeout: 10))
        XCTAssertEqual(app.textViews["pending-composer"].value as? String, "Later")
        checkPendingActions(app, "voice", "send", sendEnabled: false)
        shoot(app, "after-stopped-before-start")
        app.buttons["add-attachment"].tap()
        app.buttons["Photos"].tap()
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        checkPendingActions(app, "voice", "send", sendEnabled: false)
        app.buttons["voice"].tap()
        let speech = app.staticTexts["dictation-words"]
        XCTAssertTrue(speech.wait(for: \.label, toEqual: "Later yes, switch them, and make the timing match the desktop", timeout: 8))
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        app.buttons["dictation-cancel"].tap()
        XCTAssertTrue(app.textViews["pending-composer"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.textViews["pending-composer"].value as? String, "Later")
        XCTAssertEqual(card.label, "First, Stopped, nothing was made")
        app.buttons["composer-tile-remove"].tap()
        XCTAssertTrue(tile.waitForNonExistence(timeout: 5))
        app.buttons["Create again"].tap()
        expectSent("First", in: app)
    }

    @MainActor func testStopThenTerminateBeforeReply() {
        let app = home(["-fixture-create-preparing", "-fixture-hold-workspace-stop"])
        begin(app, words: "Keep on this phone")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "Keep on this phone, Preparing the Cloud Computer…", timeout: 10))
        app.buttons["stop"].tap()
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-resume-base"]
        app.launchForTest()
        _ = open(app)
        XCTAssertTrue(app.buttons["Create again"].waitForExistence(timeout: 15))
        XCTAssertTrue(card.label.contains("Keep on this phone"))
        XCTAssertFalse(app.buttons["session-title"].exists)
        shoot(app, "after-stopped-relaunch")
        app.buttons["close-new-session"].tap()
        XCTAssertFalse(app.buttons["workspace-99999999-aaaa-4999-8999-000000000001"].exists)
    }

    @MainActor func testFailureAfterLeavingRestoresWordsAndFiles() {
        let app = home(["-fixture-create-preparing", "-fixture-new-attachments"])
        begin(app, words: "Read this file", photo: true)
        XCTAssertTrue(app.buttons["pending-card"].wait(for: \.label, toEqual: "Read this file, Preparing the Cloud Computer…", timeout: 10))
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-resume-failed", "-fixture-new-attachments"]
        app.launchForTest()
        XCTAssertTrue(app.buttons["New Workspace"].waitForExistence(timeout: 10))
        let starts = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'"))
        XCTAssertTrue(starts.firstMatch.waitForNonExistence(timeout: 10))
        let field = open(app)
        XCTAssertTrue(app.staticTexts["The workspace couldn’t be made."].waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Read this file")
        XCTAssertTrue(app.buttons["composer-tile-remove"].exists)
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        let send = app.buttons["create-workspace"]
        let tile = app.descendants(matching: .any)["composer-tile"].firstMatch
        XCTAssertEqual(tile.value as? String ?? "", "", "The picture has something to say")
        XCTAssertTrue(send.isHittable)
        shoot(app, "after-failure-returned", settled: send)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
        expectSent("Read this file", in: app)
        let photos = app.buttons.matching(identifier: "session-photo")
        XCTAssertTrue(photos.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(photos.count, 1)
        shoot(app, "after-failure-sent", settled: photos.firstMatch)
        app.navigationBars.firstMatch.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["workspace-99999999-aaaa-4999-8999-000000000002"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["workspace-99999999-aaaa-4999-8999-000000000001"].exists)
        XCTAssertEqual(starts.count, 0)
    }

    @MainActor func testFailureInChatKeepsItsOwnCard() {
        let app = home(["-fixture-start-terminal"])
        begin(app, words: "Keep my words")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "Keep my words, The workspace couldn’t be made", timeout: 10))
        XCTAssertFalse(app.buttons["stop"].exists)
        shoot(app, "after-failure-in-chat")
        app.buttons["Try again"].tap()
        expectSent("Keep my words", in: app)
    }
}

extension NewSessionTests {
    @MainActor func testOneWaitingMessageIsCountedWhenItOpens() {
        let app = home(["-fixture-create-preparing"])
        begin(app, words: "First")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Preparing the Cloud Computer…", timeout: 10))
        card.tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "1 queued message, Preparing the Cloud Computer…", timeout: 5), card.label)
        shoot(app, "after-one-queued", settled: card)
    }

    @MainActor func testStopFromMoreKeepsOneQueueAndUnsentWords() {
        let app = home(["-fixture-create-preparing"])
        begin(app, words: "First")
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Preparing the Cloud Computer…", timeout: 10))
        app.buttons["pending-composer"].tap()
        app.textViews["pending-composer"].typeText("Second")
        app.buttons["send"].tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Second, Preparing the Cloud Computer…", timeout: 5))
        app.buttons["pending-composer"].tap()
        app.textViews["pending-composer"].typeText("Still writing")
        app.buttons["More"].tap()
        XCTAssertTrue(app.buttons["In-between messages"].waitForExistence(timeout: 5))
        let stop = app.buttons["stop-workspace"]
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        shoot(app, "after-stop-menu", settled: stop)
        stop.tap()
        XCTAssertTrue(card.wait(for: \.label, toEqual: "First, Second, Stopped, nothing was made", timeout: 10))
        XCTAssertEqual(app.textViews["pending-composer"].value as? String, "Still writing")
        XCTAssertFalse(app.buttons["stop"].exists || app.buttons["retry-create"].exists)
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == 'Create again'")).count, 1)
        card.tap()
        let rows = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'queued-'"))
        XCTAssertTrue(rows.element(boundBy: 1).waitForExistence(timeout: 5))
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.element(boundBy: 0).label, "First")
        XCTAssertEqual(rows.element(boundBy: 1).label, "Second")
        XCTAssertEqual(app.buttons.matching(identifier: "pending-card").count, 1)
        XCTAssertFalse(card.label.contains("First"))
        shoot(app, "after-stopped-queue", settled: card)
    }
}
