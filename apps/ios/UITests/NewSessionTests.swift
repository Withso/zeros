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
        let speech = app.descendants(matching: .any)["voice-transcript"].firstMatch
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: "Yes, switch them, and make the timing match the desktop", timeout: 8))
        app.buttons["voice-done"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Yes, switch them, and make the timing match the desktop")
        XCTAssertTrue(app.buttons["create-workspace"].isEnabled)
    }

    @MainActor private func prepareDictation(_ app: XCUIApplication, entry: XCUIElement) throws -> XCUIElement {
        chooseProject(app)
        app.buttons["add-attachment"].tap()
        app.buttons["Photos"].tap()
        let tile = app.descendants(matching: .any)["attachment"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        entry.tap()
        entry.typeText("reply.")
        XCTAssertEqual(entry.value as? String, "reply.")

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
        XCTAssertEqual(entry.value as? String, "reply here.")
        XCTAssertEqual(try selection(), NSRange(location: 10, length: 0))
        XCTAssertEqual(tile.value as? String, "Photo")
        return tile
    }

    @MainActor func testClosingWhileDictatingKeepsThePreviewAndPhoto() throws {
        let app = home(["-fixture-voice", "-fixture-new-attachments", "-fixture-new-typing"])
        let entry = open(app)
        let tile = try prepareDictation(app, entry: entry)
        app.buttons["voice"].tap()
        let speech = app.descendants(matching: .any)["voice-transcript"].firstMatch
        let phrase = "Yes, switch them, and make the timing match the desktop"
        let preview = "reply here yes, switch them, and make the timing match the desktop."
        XCTAssertTrue(speech.waitForExistence(timeout: 5))
        XCTAssertTrue(speech.wait(for: \.label, toEqual: phrase, timeout: 8))
        XCTAssertTrue(app.buttons["voice-done"].isHittable)
        close(app)
        let saved = app.buttons.matching(NSPredicate(format: "label == %@ AND value == %@", "New Workspace", preview))
        XCTAssertTrue(saved.firstMatch.waitForExistence(timeout: 5))
        try checkEditor(app, open(app), preview)
        XCTAssertTrue(tile.exists)
        XCTAssertEqual(tile.value as? String, "Photo")
        XCTAssertFalse(app.buttons["voice-cancel"].exists)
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
        XCTAssertTrue(app.staticTexts["Codex isn’t set up for Example organization."].exists)
        XCTAssertEqual(field.value as? String, "keep my choice")
        XCTAssertFalse(send.isEnabled)
        shoot(app, "new-unavailable-agent", settled: pick)
        pick.tap()
        row(app, "Claude Code").tap()
        XCTAssertTrue(options.label.contains("Claude Code"))
        XCTAssertTrue(send.isEnabled)
        send.tap()
        XCTAssertTrue(app.buttons["session-title"].waitForExistence(timeout: 15))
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
        let app = home(["-fixture-new-paste", "-fixture-new-typing"])
        let entry = open(app)
        chooseProject(app)
        entry.tap()
        entry.typeText("replace this")
        XCTAssertEqual(entry.value as? String, "replace this")
        // Tap at the end caret to open the field's native edit menu.
        entry.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        let selectAll = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Select All'")).firstMatch
        XCTAssertTrue(selectAll.waitForExistence(timeout: 5))
        selectAll.tap()
        let selected = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'new-session-paste-status' AND label BEGINSWITH 'focused 0 12 '")).firstMatch
        guard selected.waitForExistence(timeout: 5), entry.value as? String == "replace this" else {
            return XCTFail("Expected the entire original text to be selected")
        }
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
        let remove = app.buttons["remove-attachment"]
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
            app.typeKey(.rightArrow, modifierFlags: [])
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
        let remove = app.buttons.matching(identifier: "remove-attachment")
        XCTAssertTrue(remove.element(boundBy: 1).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(field.value as? String, "keep both files")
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
        let cancel = app.buttons["voice-cancel"]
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
        let tile = app.descendants(matching: .any)["attachment"].firstMatch
        if photo {
            app.buttons["add-attachment"].tap()
            app.buttons["Photos"].tap()
            XCTAssertTrue(gate.wait(for: \.label, toEqual: "importing", timeout: 5))
            XCTAssertEqual(tile.value as? String, "Preparing")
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
            XCTAssertEqual(tile.value as? String, "Preparing")
            gate.tap()
            XCTAssertTrue(app.buttons["create-workspace"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
            XCTAssertEqual(tile.value as? String, "Photo")
            try checkEditor(app, entry, complete)
        }
        XCTAssertEqual(gate.label, "saving")
        // First finish the old write alone, then let the new words and files reach disk.
        for phase in ["writing edits", "saved"] {
            gate.tap()
            XCTAssertTrue(gate.wait(for: \.label, toEqual: phase, timeout: 5))
            try checkEditor(app, entry, complete)
            XCTAssertEqual(options.label, choices)
            if photo { XCTAssertEqual(tile.value as? String, "Photo") }
        }
        close(app)
        try checkEditor(app, open(app), complete)
        XCTAssertEqual(options.label, choices)
        if photo { XCTAssertEqual(tile.value as? String, "Photo") }
        close(app)
        app.terminate()
        app.launchForTest()
        let restored = open(app)
        XCTAssertTrue(options.wait(for: \.label, toEqual: choices, timeout: 5))
        try checkEditor(app, restored, complete)
        if photo { XCTAssertEqual(tile.value as? String, "Photo") }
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
