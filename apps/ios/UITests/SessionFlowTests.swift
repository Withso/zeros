import XCTest

class SessionUploadCase: SessionAsksCase {
    /// The workspace you may write in.
    static let own = "33333333-aaaa-4333-8333-333333333333"

    @MainActor func title(_ app: XCUIApplication) -> XCUIElement { app.buttons["session-title"].firstMatch }

    @MainActor func message(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label CONTAINS %@", text)).firstMatch
    }

    /// Chooses a chat in the title's menu.
    @MainActor func choose(_ chat: String, _ app: XCUIApplication) {
        press(title(app))
        let choice = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", chat)).firstMatch
        // At the largest size the menu can load later chats only as they scroll into view.
        if !choice.waitForExistence(timeout: 1) || !choice.isHittable {
            let menu = app.collectionViews.firstMatch
            if menu.waitForExistence(timeout: 5) {
                for _ in 0..<6 where !choice.exists || !choice.isHittable {
                    if choice.exists && choice.frame.midY < menu.frame.midY { menu.swipeDown(velocity: .slow) }
                    else { menu.swipeUp(velocity: .slow) }
                }
            }
        }
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        press(choice)
        XCTAssertTrue(app.buttons["All chats"].waitForNonExistence(timeout: 5), "The menu stayed open")
    }

    @MainActor func sendWithHeldFile(_ arguments: String..., realNoticeTiming: Bool = false) -> XCUIApplication {
        // Another chat looks up the selected workspace in Home's list.
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-upload-after-next"] + arguments
        app.launchForTest(realNoticeTiming: realNoticeTiming)
        let workspace = app.buttons["workspace-" + Self.own]
        XCTAssertTrue(workspace.waitForExistence(timeout: 20))
        press(workspace)
        XCTAssertTrue(title(app).waitForExistence(timeout: 20))
        choose("Planning session", app)
        let field = app.textViews["composer-text"], send = app.buttons["composer-send"]
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type("Check this", into: field)
        press(app.buttons["composer-add"])
        press(app.buttons["Another chat"])
        press(app.buttons["chat-chat-6"].firstMatch)
        press(app.buttons["chats-done"])
        XCTAssertTrue(app.buttons["composer-tile-remove"].firstMatch.waitForExistence(timeout: 5))
        press(send)
        return app
    }
}

class SessionLaunchCase: SessionUploadCase {
    private static let organization = "22222222-2222-4222-8222-222222222222"

    func link(_ workspace: String) throws -> URL {
        try XCTUnwrap(URL(string: "build.zeros.ios.alpha://workspace/\(Self.organization)/\(workspace)"))
    }

    /// Opens a workspace by its link, which leads to one of its chats, and from there the chat you name.
    @MainActor func open(_ chat: String? = nil, in workspace: String = own, _ arguments: String...) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        if arguments.contains("-fixture-change-count") { app.launchEnvironment["FIXTURE_COUNT_RUN"] = UUID().uuidString }
        app.launchForTest()
        app.open(try link(workspace))
        XCTAssertTrue(title(app).waitForExistence(timeout: 20), "The workspace’s chat didn’t open")
        if let chat { choose(chat, app) }
        return app
    }

    @MainActor func say(_ text: String, _ app: XCUIApplication) {
        // On iOS 27 it says that it isn't in reach, and takes the tap.
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type(text, into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
    }
}

/// Whole ways through a session of the example app, whose server takes messages, holds them and stops as the real one
/// does. How each card and row looks is tested on samples, in the other classes of the session.
final class SessionFlowTests: SessionLaunchCase {
    /// The one you may only read.
    private static let readOnly = "44444444-4444-4444-8444-444444444444"
    private static let archived = "22222222-aaaa-4222-8222-222222222222"

    override func setUp() { continueAfterFailure = false }

    @MainActor func testRecordedChangesInASleepingChat() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-asleep", "-fixture-recorded-files")
        for visit in 1...2 {
            XCTAssertTrue(app.buttons["copy-answer"].waitForExistence(timeout: 10))
            let steps = app.buttons["work-examples"]
            XCTAssertTrue(steps.waitForExistence(timeout: 5))
            XCTAssertEqual(steps.label, "Edited 4 files, 29 lines added, 9 removed")
            XCTAssertGreaterThanOrEqual(steps.frame.height, 44)
            XCTAssertLessThan(steps.frame.height, 50)
            XCTAssertFalse(app.buttons["turn-change"].firstMatch.exists)
            if visit == 1 { shoot(app, "turn-totals", settled: steps) }
            press(steps)
            let files = app.buttons.matching(identifier: "turn-change")
            let last = files.element(boundBy: 3)
            XCTAssertTrue(last.waitForExistence(timeout: 5))
            XCTAssertEqual(files.count, 4)
            XCTAssertFalse(app.buttons["turn-changes-more"].exists)
            XCTAssertTrue(last.label.hasPrefix("Test.swift, deleted"))
            XCTAssertGreaterThanOrEqual(last.frame.height, 44)
            XCTAssertEqual(files.element(boundBy: 0).label, "Lead.swift, renamed, was Old.swift, 6 lines added, 2 removed")
            XCTAssertTrue(files.element(boundBy: 1).label.hasPrefix("Left/Sources/Glyph.swift,"))
            XCTAssertTrue(files.element(boundBy: 2).label.hasPrefix("Right/Sources/Glyph.swift,"))
            if visit == 1 {
                shoot(app, "turn-files-in-steps", settled: last)
                press(files.element(boundBy: 0))
                XCTAssertTrue(element(app, "session-asleep").waitForExistence(timeout: 10))
                press(app.navigationBars["Lead.swift"].buttons["Close"])
                XCTAssertTrue(last.waitForExistence(timeout: 5))
                press(last)
                XCTAssertTrue(element(app, "session-asleep").waitForExistence(timeout: 10))
                press(app.navigationBars["Test.swift"].buttons["Close"])
                XCTAssertTrue(last.waitForExistence(timeout: 5))
                press(app.buttons["Close"].firstMatch)
                goes(app, "steps-sheet")
                choose("Empty session", app)
                XCTAssertTrue(last.waitForNonExistence(timeout: 5))
                choose("Planning session", app)
            }
        }
    }

    @MainActor func testRecordedTotalsAtLargestText() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-asleep", "-fixture-recorded-files",
                           "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        let steps = app.buttons["work-examples"]
        XCTAssertTrue(steps.waitForExistence(timeout: 10))
        for _ in 0..<3 where !steps.isHittable { element(app, "session-timeline").swipeDown() }
        XCTAssertEqual(steps.label, "Edited 4 files, 29 lines added, 9 removed")
        XCTAssertLessThanOrEqual(steps.frame.maxX, app.frame.maxX)
        // One line for the title and one for the pair of counts.
        XCTAssertLessThan(steps.frame.height, 150)
        shoot(app, "turn-totals-largest", settled: steps)
        press(steps)
        let files = app.buttons.matching(identifier: "turn-change")
        let first = files.firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        let corner = app.coordinate(withNormalizedOffset: .zero), middle = app.frame.width / 2
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        corner.withOffset(CGVector(dx: middle, dy: close.frame.midY))
            .press(forDuration: 0.05, thenDragTo: corner.withOffset(CGVector(dx: middle, dy: 40)))
        XCTAssertGreaterThanOrEqual(first.frame.height, 44)
        XCTAssertEqual(files.count, 4)
        XCTAssertFalse(app.buttons["turn-changes-more"].exists)
        for file in files.allElementsBoundByIndex where file.isHittable {
            XCTAssertGreaterThan(file.frame.height, 110, "The whole name stands over its counts")
        }
        shoot(app, "turn-files-largest", settled: first)
    }

    @MainActor func testRecordedChangesLoadTheOpeningOfALongTurn() throws {
        let app = try open("Long session", in: Self.own, "-fixture-asleep", "-fixture-recorded-files")
        XCTAssertTrue(words(app, "Notebook entry 503").waitForExistence(timeout: 15))
        let steps = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Edited 4 files'")).firstMatch
        XCTAssertTrue(steps.waitForExistence(timeout: 10))
        press(steps)
        let files = app.buttons.matching(identifier: "turn-change")
        XCTAssertTrue(files.element(boundBy: 3).waitForExistence(timeout: 10))
        XCTAssertEqual(files.count, 4)
        XCTAssertFalse(app.buttons["turn-changes-more"].exists)
    }

    @MainActor func testRecordedChangesStayOutOfAViewOnlyChat() throws {
        let app = try open("Planning session", in: Self.readOnly, "-fixture-recorded-files")
        XCTAssertTrue(app.buttons["copy-answer"].waitForExistence(timeout: 10))
        XCTAssertFalse(words(app, "Edited 4 files").exists)
        press(app.buttons["work-examples"])
        XCTAssertTrue(app.buttons["step-examples"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["turn-changes-more"].exists)
        XCTAssertFalse(app.buttons["turn-change"].firstMatch.exists)
        XCTAssertFalse(app.buttons["composer-field"].exists)
        XCTAssertFalse(app.textViews["composer-text"].exists)
        XCTAssertFalse(app.buttons["session-wake"].exists)
    }

    @MainActor func testAnotherModelAppearsOnceBetweenAnsweredTurns() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-model-change")
        let timeline = element(app, "session-timeline")
        let lines = timeline.descendants(matching: .any).matching(identifier: "chat-line")
        let line = lines.firstMatch
        XCTAssertTrue(eventually(10) { lines.count == 1 && line.label == "Now with Sonnet 5.6" })
        XCTAssertLessThan(words(app, "Ready.").frame.maxY, line.frame.midY)
        XCTAssertLessThan(line.frame.midY, message(app, "Build it").frame.minY)
        shoot(app, "session-44-model", settled: line)
    }

    @MainActor func testOnlyNewestAnswerHasButtonsAndOlderMenuStillOpens() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-model-change")
        let older = words(app, "Ready."), last = words(app, "Checked.")
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        for action in ["copy-answer", "share-answer"] {
            let matches = app.buttons.matching(identifier: action)
            XCTAssertTrue(matches.firstMatch.waitForExistence(timeout: 5))
            XCTAssertEqual(matches.count, 1)
            XCTAssertGreaterThan(matches.firstMatch.frame.midY, last.frame.midY)
        }
        shoot(app, "latest-answer-actions", settled: last)
        hold(older)
        XCTAssertTrue(app.buttons["Copy"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Share…"].exists)
    }

    @MainActor func testPlanAnswersAndSwitchesInHistory() throws {
        let app = try open("List every MCP", in: Self.own, "-fixture-chat-decisions")
        let plan = app.buttons["plan-record"]
        XCTAssertTrue(plan.waitForExistence(timeout: 10))
        XCTAssertEqual(plan.label, "Plan approved")
        XCTAssertGreaterThanOrEqual(plan.frame.height, 44)
        let notes = element(app, "session-timeline").descendants(matching: .any).matching(identifier: "chat-line")
        XCTAssertTrue(eventually { notes.count == 2 })
        XCTAssertEqual(notes.element(boundBy: 0).label, "Full access, Sonnet 5.6")
        XCTAssertEqual(notes.element(boundBy: 1).label, "Context compacted")
        let answers = app.staticTexts.matching(identifier: "question-answer")
        XCTAssertEqual(answers.count, 3)
        let first = answers.element(boundBy: 0), second = answers.element(boundBy: 1)
        XCTAssertTrue(first.label.contains("Notebook") && second.label.contains("Both"))
        XCTAssertLessThan(first.frame.maxY, second.frame.minY)
        XCTAssertEqual(first.frame.maxX, second.frame.maxX, accuracy: 2)
        XCTAssertGreaterThan(first.frame.midX, app.frame.midX)
        shoot(app, "plan-answers-and-notes", settled: second)
        let privateAnswer = answers.element(boundBy: 2)
        XCTAssertEqual(privateAnswer.label, "Answered")
        hold(privateAnswer)
        XCTAssertFalse(app.buttons["Copy"].exists || app.buttons["Share…"].exists)
        XCTAssertFalse(words(app, "Private input").exists)
        press(plan)
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
        let detail = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Check the examples'")).firstMatch
        XCTAssertTrue(detail.waitForExistence(timeout: 5))
        shoot(app, "recorded-plan-open")
    }

    @MainActor func testOnlyTheNewestFinishedAnswerHasButtonsWhileWorking() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-model-change", "-fixture-stop-pending", "-fixture-working-after-send")
        let last = words(app, "Checked.")
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        say("Check the notebook", app)
        let live = element(app, "session-live")
        XCTAssertTrue(live.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.hasSuffix("Working") == true })
        for action in ["copy-answer", "share-answer"] {
            let buttons = app.buttons.matching(identifier: action)
            XCTAssertTrue(eventually { buttons.count == 1 && buttons.firstMatch.frame.midY > last.frame.midY })
            XCTAssertLessThan(buttons.firstMatch.frame.midY, live.frame.minY)
        }
        shoot(app, "latest-answer-while-working", settled: live)
    }

    @MainActor func testWorkingTitleWhileScrollingAwayFromTheRunningLine() throws {
        let app = try open("Long session", in: Self.own, "-fixture-stop-pending", "-fixture-working-after-send")
        XCTAssertTrue(words(app, "Notebook entry 503").waitForExistence(timeout: 15))
        say("Check the notebook", app)
        try checkWorkingTitle(app, line: element(app, "session-live"), picture: "working-line")
    }

    @MainActor func testWorkingTitleWhileScrollingAwayFromCompaction() throws {
        let app = try open("Long session", in: Self.own, "-fixture-compacting")
        let line = element(app, "chat-line")
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        XCTAssertTrue(line.label.contains("Compacting the chat"))
        XCTAssertFalse(element(app, "session-live").exists)
        try checkWorkingTitle(app, line: line, picture: "compacting-line")
    }

    @MainActor func testStopDuringCompactionShowsOnlyTheStoppingLine() throws {
        let app = try open("Long session", in: Self.own, "-fixture-compacting")
        let compact = element(app, "chat-line"), live = element(app, "session-live")
        XCTAssertTrue(compact.waitForExistence(timeout: 10))
        XCTAssertTrue(compact.label.contains("Compacting the chat"))
        XCTAssertFalse(live.exists)
        press(app.buttons["stop"])
        XCTAssertTrue(eventually { live.exists && live.label.contains("Stopping…") && !compact.exists })
        XCTAssertFalse(app.buttons["stop"].isEnabled)
        try checkWorkingTitle(app, line: live, picture: "stopping-compaction")
        XCTAssertTrue(live.label.contains("Stopping…"))
        XCTAssertFalse(compact.exists)
    }

    @MainActor private func checkWorkingTitle(_ app: XCUIApplication, line: XCUIElement, picture: String) throws {
        let timeline = element(app, "session-timeline")
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.hasSuffix("Working") == true })
        shoot(app, picture + "-visible", settled: line)
        let initial = try titleInk(app)
        for _ in 0..<3 where line.exists && line.frame.minY < timeline.frame.maxY { timeline.swipeDown() }
        XCTAssertTrue(eventually { !line.exists || line.frame.minY >= timeline.frame.maxY })
        XCTAssertTrue((title(app).value as? String)?.hasSuffix("Working") == true)
        shoot(app, picture + "-away")
        let away = try titleInk(app)
        press(app.buttons["jump-latest"])
        XCTAssertTrue(eventually { line.exists && line.frame.midY < timeline.frame.maxY })
        shoot(app, picture + "-returned", settled: line)
        let returned = try titleInk(app)
        XCTAssertTrue((title(app).value as? String)?.hasSuffix("Working") == true)
        let shifted = zip(initial, away).count { $0 != $1 }
        XCTAssertGreaterThan(shifted, initial.count / 12, "The title did not move to make room for the mark")
        XCTAssertLessThan(zip(initial, returned).count { $0 != $1 }, shifted / 2, "The mark did not yield on return")
    }

    /// Compare the middle of the headline. The leading mark shifts the letters, but its animation is outside the crop.
    @MainActor private func titleInk(_ app: XCUIApplication) throws -> [Bool] {
        let picture = XCUIScreen.main.screenshot().image
        let frame = title(app).frame
        let part = CGRect(x: frame.midX - 50, y: frame.midY - 19, width: 100, height: 18)
        let rect = part.applying(CGAffineTransform(scaleX: picture.scale, y: picture.scale))
        let crop = try XCTUnwrap(picture.cgImage?.cropping(to: rect))
        var greys = [UInt8](repeating: 0, count: 100 * 18)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: 100, height: 18, bitsPerComponent: 8, bytesPerRow: 100,
                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(crop, in: CGRect(x: 0, y: 0, width: 100, height: 18))
        }
        return greys.map { $0 > 110 }
    }
}

final class SessionSendingTests: SessionLaunchCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testTryAgainShowsTheRequestOnce() throws {
        try retry(missingModel: false)
    }

    @MainActor func testChoosingAnotherModelShowsTheRequestOnce() throws {
        try retry(missingModel: true)
    }

    @MainActor private func retry(missingModel: Bool) throws {
        let chat = missingModel ? "Missing model" : "Stopped session"
        let app = try open(chat, in: Self.own, "-fixture-retry")
        let request = "Check the notebook"
        XCTAssertTrue(message(app, request).waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["trouble-act"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["session-pull-request"].exists)
        if !missingModel {
            XCTAssertTrue(words(app, "The agent stopped").waitForExistence(timeout: 5))
            XCTAssertTrue(words(app, "The agent stopped").label.contains("Something went wrong"))
            XCTAssertEqual(app.buttons["trouble-act"].label, "Try again")
            XCTAssertFalse(app.buttons["queue-card"].exists || app.buttons["waiting-messages"].exists)
            shoot(app, "dock-card", settled: app.buttons["trouble-act"])
        }
        press(app.buttons["trouble-act"])
        if missingModel { press(app.buttons["Sonnet 5.5"]) }
        goes(app, "trouble-card")
        let bubbles = app.descendants(matching: .any).matching(identifier: "message-text")
        func check() {
            XCTAssertTrue(eventually { bubbles.count == 2 })
            XCTAssertEqual(bubbles.matching(NSPredicate(format: "label CONTAINS %@", request)).count, 1)
            XCTAssertTrue(message(app, "Continue").exists)
        }
        check()
        choose(missingModel ? "Stopped session" : "Missing model", app)
        XCTAssertTrue(app.buttons["trouble-act"].waitForExistence(timeout: 10))
        choose(chat, app)
        check()
        shoot(app, missingModel ? "retry-model" : "retry-again", settled: message(app, "Continue"))
    }

    @MainActor func testWordsTypedDuringAnUploadStayForTheNextMessage() throws {
        let app = sendWithHeldFile(), field = app.textViews["composer-text"]
        let card = app.buttons["queue-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.hasPrefix("Check this"), card.label)
        XCTAssertFalse(card.label.contains("queued message"), card.label)
        XCTAssertTrue(card.label.contains("Waiting for your files"), card.label)
        goes(app, "composer-tile")
        XCTAssertTrue(eventually { (field.value as? String ?? "").isEmpty })
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("next", into: field)
        let first = message(app, "Check this")
        XCTAssertTrue(first.waitForExistence(timeout: 20))
        XCTAssertFalse(first.label.contains("next"))
        XCTAssertTrue(eventually { (field.value as? String)?.contains("next") == true })
        press(app.buttons["composer-send"])
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5))
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, "next").waitForExistence(timeout: 5))
    }

    @MainActor func testALargeFileContinuesAfterLeavingTheAppAndLosingAReply() {
        let app = sendWithHeldFile("-fixture-resume-file")
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 10))
        XCUIDevice.shared.press(.home)
        // iOS may keep the process running. The fixture accepts the first chunk only in the background.
        _ = app.wait(for: .runningBackgroundSuspended, timeout: 10)
        app.activate()
        XCTAssertTrue(message(app, "Check this").waitForExistence(timeout: 25))
        goes(app, "queue-card")
    }

    @MainActor func testAStopElsewhereDuringUploadNeedsResume() {
        let app = sendWithHeldFile("-fixture-stop-during-upload")
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 10))
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("next", into: app.textViews["composer-text"])
        let resume = app.buttons["resume-queue"]
        XCTAssertTrue(resume.waitForExistence(timeout: 10))
        XCTAssertFalse(message(app, "Check this").exists)
        press(resume)
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Check this").waitForExistence(timeout: 10))
        XCTAssertEqual(app.textViews["composer-text"].value as? String, "next")
    }

    @MainActor func testEditingAWaitingUploadBringsBackTheFileAndWords() {
        let app = sendWithHeldFile()
        press(app.buttons["queue-card"])
        hold(row(app, "Check this"))
        press(app.buttons["Edit"])
        XCTAssertTrue(element(app, "composer-tile").waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { app.textViews["composer-text"].value as? String == "Check this" })
        XCTAssertFalse(message(app, "Check this").exists)
    }

    @MainActor func testAnotherAgentReopensTheEditedMessageWithoutTheRemovedFile() {
        let app = sendWithHeldFile("-fixture-move-edit")
        press(app.buttons["queue-card"])
        hold(row(app, "Check this"))
        press(app.buttons["Edit"])
        press(app.buttons["composer-tile-remove"].firstMatch)
        let field = app.textViews["composer-text"]
        type("again", into: field)
        let edited = field.value as? String ?? ""
        XCTAssertTrue(edited.contains("again"))
        press(app.buttons["model-menu"])
        press(app.buttons["Other agents"])
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Codex'")).firstMatch)
        press(app.buttons["composer-send"])
        XCTAssertTrue(eventually(10) { (self.title(app).value as? String)?.contains("Planning session") == false })
        press(app.buttons["queue-card"])
        hold(row(app, edited))
        press(app.buttons["Edit"])
        XCTAssertTrue(eventually { field.value as? String == edited })
        XCTAssertFalse(element(app, "composer-tile").exists)
    }

    @MainActor func testClosingDuringAnUploadKeepsADraftInThatChat() {
        // The temporary Undo line must give way to the closed chat's own Open again action.
        let app = sendWithHeldFile(realNoticeTiming: true)
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 10))
        if app.keyboards.firstMatch.exists {
            app.swipeDown()
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        }
        press(app.buttons["More"].firstMatch)
        press(app.buttons["Close chat"])
        press(app.alerts["Close this chat?"].buttons["Close"])
        XCTAssertTrue(eventually { (self.title(app).value as? String)?.contains("Planning session") == false })
        press(title(app))
        press(app.buttons["All chats"])
        press(words(app, "Closed chats"))
        press(words(app, "Planning session"))
        XCTAssertTrue(app.staticTexts["Closed"].firstMatch.waitForExistence(timeout: 10))
        let reopen = app.buttons["session-notice-action"]
        XCTAssertEqual(reopen.label, "Open again")
        press(reopen)
        XCTAssertTrue(element(app, "composer-tile").waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { app.textViews["composer-text"].value as? String == "Check this" })
        XCTAssertFalse(app.buttons["queue-card"].exists)
        XCTAssertFalse(message(app, "Check this").exists)
    }

    @MainActor func testRetryAfterAFullDiskSendsTheEditedWordsOnce() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-full-disk")
        say("Check payment", app)
        let retry = app.buttons["trouble-act"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "iPhone is full, not saved").exists)
        XCTAssertEqual(retry.label, "Try again")
        XCTAssertFalse(message(app, "Check payment").exists)
        let field = app.textViews["composer-text"]
        XCTAssertEqual(field.value as? String, "Check payment")
        type(" totals", into: field)
        press(retry)
        goes(app, "trouble-card")
        XCTAssertTrue(message(app, "Check payment totals").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testAFullDiskKeepsThePhotoForTryAgain() throws {
        try retryPhoto("-fixture-full-photo")
    }

    @MainActor func testAFullDiskKeepsAPickedPhotoAfterPhotosLetsGo() throws {
        try retryPhoto("-fixture-full-picked")
    }

    @MainActor private func retryPhoto(_ argument: String) throws {
        let app = try open("Planning session", in: Self.own, argument)
        // Open the menu from the closed field so dismissing the keyboard cannot replace its button.
        press(app.buttons["composer-add"])
        press(app.buttons["Photos"])
        let retry = app.buttons["trouble-act"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "iPhone is full, not saved").exists)
        XCTAssertTrue(element(app, "composer-tile").exists)
        XCTAssertFalse(app.buttons["queue-card"].exists)
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("Look here", into: app.textViews["composer-text"])
        press(retry)
        XCTAssertTrue(message(app, "Look here").waitForExistence(timeout: 15))
        goes(app, "trouble-card")
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testAPhotoStillInCloudCannotBeLeftOutBySend() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-missing-photo")
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        let field = app.textViews["composer-text"]
        type("Look at the photo", into: field)
        press(app.buttons["composer-add"])
        press(app.buttons["Photos"])
        let tile = element(app, "composer-tile")
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        XCTAssertTrue((tile.value as? String ?? "").contains("Being made ready"))
        press(app.buttons["composer-send"])
        XCTAssertTrue(eventually { (tile.value as? String ?? "").contains("Not found") })
        XCTAssertEqual(field.value as? String, "Look at the photo")
        XCTAssertFalse(message(app, "Look at the photo").exists)
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testMissingModelKeepsTheMessageUntilAPick() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-retired-model")
        say("Format the notebook", app)
        let choose = app.buttons["choose-agent"]
        XCTAssertTrue(choose.waitForExistence(timeout: 10))
        XCTAssertEqual(choose.label, "Choose a model")
        XCTAssertFalse(message(app, "Format the notebook").exists)
        press(choose)
        XCTAssertTrue(app.buttons["Sonnet 5.5"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Codex"].exists)
        press(app.buttons["Sonnet 5.5"])
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Format the notebook").waitForExistence(timeout: 10))
    }

    @MainActor func testMissingAgentTakesTheMessageToANewChat() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-missing-agent")
        say("Check the examples", app)
        let queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) { queue.exists && queue.label.contains("Cursor isn’t set up") })
        XCTAssertEqual(app.buttons["choose-agent"].label, "Choose an agent")
        press(app.buttons["choose-agent"])
        press(app.buttons["Codex"])
        press(app.buttons["GPT-5.5"])
        XCTAssertTrue(message(app, "Check the examples").waitForExistence(timeout: 10))
        XCTAssertFalse((title(app).value as? String ?? "").contains("Planning session"))
        choose("Planning session", app)
        XCTAssertTrue(app.buttons["copy-answer"].waitForExistence(timeout: 10))
        XCTAssertFalse(message(app, "Check the examples").exists)
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testBackgroundTaskBesideChangedFiles() throws {
        try checkTaskAndFiles(lines: false)
        try checkTaskAndFiles(lines: true)
    }

    @MainActor private func checkTaskAndFiles(lines: Bool) throws {
        let app = try lines
            ? open("Planning session", in: Self.own, "-fixture-dock-tasks", "-fixture-change-count", "-fixture-dock-lines")
            : open("Planning session", in: Self.own, "-fixture-dock-tasks", "-fixture-change-count")
        defer { app.terminate() }
        let task = app.buttons["background-head"], files = app.buttons["session-pull-request"]
        XCTAssertTrue(task.waitForExistence(timeout: 15))
        XCTAssertTrue(files.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 5))
        waitUntilStill(files)
        XCTAssertEqual(task.label, "1 background task")
        XCTAssertEqual(files.label, "3 changed files")
        XCTAssertTrue(task.isHittable && files.isHittable)
        XCTAssertEqual(task.frame.midY, files.frame.midY, accuracy: 1)
        XCTAssertEqual(files.frame.minX - task.frame.maxX, 8, accuracy: 1)
        XCTAssertEqual((task.frame.minX + files.frame.maxX) / 2, app.frame.midX, accuracy: 1)
        XCTAssertEqual(element(app, "composer").frame.minY - files.frame.maxY, 10, accuracy: 1)
        // The stream mark and “1 task” must both fit. A bare number is narrower.
        XCTAssertGreaterThanOrEqual(task.frame.width, 86)
        for button in [task, files] { XCTAssertGreaterThanOrEqual(button.frame.height, 44) }
        if lines {
            XCTAssertTrue(eventually { files.value as? String == "149 lines added, 105 lines removed" })
            XCTAssertGreaterThan(files.frame.width, 135)
        } else {
            XCTAssertEqual(files.value as? String ?? "", "")
        }
        shoot(app, lines ? "dock-task-files-counts" : "dock-task-files", settled: files)
    }

    /// One message is on its way, the next one waits behind it, Stop holds what waits, and Resume lets it go.
    @MainActor func testMessagesGoOneAfterTheOther() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled")
        XCTAssertFalse(app.buttons["stop"].exists)
        say("Run the parity tests", app)
        XCTAssertTrue(message(app, "Run the parity tests").waitForExistence(timeout: 5), "It doesn’t stand in the chat")
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["queue-card"].exists, "Nothing holds it")
        XCTAssertFalse(app.buttons["session-pull-request"].exists)
        shoot(app, "dock-no-pills", settled: app.buttons["stop"])

        say("Then open a PR", app)
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5), "The second one doesn’t wait")
        XCTAssertFalse(message(app, "Then open a PR").exists, "It stands in the chat before it is sent")

        closeDockKeyboard(app)
        let queue = app.buttons["queue-card"]
        waitUntilStill(queue)
        XCTAssertEqual(queue.label, "1 queued message")
        XCTAssertEqual(queue.value as? String, "Collapsed")
        XCTAssertEqual(queue.frame.midX, app.frame.midX, accuracy: 1)
        XCTAssertTrue(app.buttons["stop"].isEnabled)
        XCTAssertFalse(app.buttons["background-head"].exists || app.buttons["session-pull-request"].exists)
        XCTAssertLessThanOrEqual(message(app, "Run the parity tests").frame.maxY, queue.frame.minY + 1)
        shoot(app, "dock-one-queued", settled: queue)

        press(app.buttons["stop"])
        XCTAssertTrue(words(app, "Stopped by you").waitForExistence(timeout: 5))
        let card = app.buttons["queue-card"]
        XCTAssertTrue(eventually { card.exists && card.label.hasPrefix("Then open a PR") && card.label.contains("Paused after Stop") })
        XCTAssertFalse(card.label.contains("queued message"))
        XCTAssertFalse(app.buttons["session-pull-request"].exists)
        shoot(app, "waiting-paused", settled: card)
        XCTAssertFalse(row(app, "Then open a PR").exists)
        let resume = app.buttons["resume-queue"]
        XCTAssertTrue(resume.waitForExistence(timeout: 5))
        shoot(app, "dock-one-paused", settled: resume)
        press(resume)
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Then open a PR").waitForExistence(timeout: 5))
    }

    @MainActor func testAnAcceptedMessageHidesWorkspaceStatusBeforeLiveActivityArrives() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-pull", "draft", "-fixture-stop-cancelled")
        let status = app.buttons["session-pull-request"]
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        say("Check the latest patch", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        if app.keyboards.firstMatch.exists { app.swipeDown() }
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 5))
        XCTAssertTrue(status.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].exists)
    }

    @MainActor func testBackgroundWorkAndQueueShareOneRowUntilOpened() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled", "-fixture-dock-tasks")
        say("Run tests", app)
        let tasks = app.buttons["background-head"], queue = app.buttons["queue-card"]
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        say("Check the results", app)
        XCTAssertTrue(queue.waitForExistence(timeout: 10))
        closeDockKeyboard(app)
        XCTAssertTrue(tasks.waitForExistence(timeout: 10))
        waitUntilStill(queue)
        XCTAssertEqual(tasks.label, "1 background task")
        XCTAssertEqual(queue.label, "1 queued message")
        XCTAssertGreaterThanOrEqual(tasks.frame.width, 86)
        XCTAssertGreaterThanOrEqual(queue.frame.width, 105)
        XCTAssertEqual(tasks.frame.midY, queue.frame.midY, accuracy: 1)
        XCTAssertEqual(queue.frame.minX - tasks.frame.maxX, 8, accuracy: 1)
        XCTAssertEqual(queue.frame.height, 44, accuracy: 1)
        XCTAssertFalse(app.buttons["session-pull-request"].exists)
        shoot(app, "dock-two-pills", settled: queue)
        press(tasks)
        XCTAssertTrue(app.buttons["background-run"].waitForExistence(timeout: 5))
        XCTAssertFalse(queue.exists)
        press(tasks)
        press(queue)
        XCTAssertTrue(row(app, "Check the results").waitForExistence(timeout: 5))
        XCTAssertFalse(tasks.exists)
        press(queue)
        XCTAssertTrue(tasks.waitForExistence(timeout: 5))
        press(app.buttons["composer-field"])
        type("Next", into: app.textViews["composer-text"])
        XCTAssertTrue(tasks.waitForNonExistence(timeout: 5))
        XCTAssertTrue(queue.isHittable)
        shoot(app, "dock-typing-queued", settled: queue)
    }

    @MainActor func testBackgroundListScrollsAndFolds() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-dock-tasks", "-fixture-long-task-list")
        let head = app.buttons["background-head"], last = app.buttons["background-run-8"]
        press(head)
        let first = app.buttons["background-run"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue(first.isHittable)
        XCTAssertFalse(last.isHittable)
        first.swipeUp()
        XCTAssertTrue(eventually { last.isHittable && !first.isHittable })
        shoot(app, "dock-task-list-scrolled", settled: last)
        press(head)
        XCTAssertTrue(last.waitForNonExistence(timeout: 5))
        XCTAssertEqual(head.value as? String, "Collapsed")
    }

    @MainActor func testStatusFloatsAtTheEndAndBesideTheArrow() throws {
        let app = try open("Long session", in: Self.own, "-fixture-pull", "draft", "-fixture-opening-long")
        let pill = app.buttons["session-pull-request"], jump = app.buttons["jump-latest"]
        XCTAssertTrue(pill.waitForExistence(timeout: 15))
        XCTAssertTrue(eventually(10) { pill.value as? String == "20 lines added, 4 lines removed" })
        XCTAssertTrue(words(app, "You said: Notebook entry 503").waitForExistence(timeout: 15))
        waitUntilStill(pill)
        XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
        XCTAssertEqual(pill.frame.midX, app.frame.midX, accuracy: 1)
        XCTAssertEqual(pill.frame.height, 44, accuracy: 1)
        XCTAssertEqual(element(app, "composer").frame.height, 48, accuracy: 1)
        XCTAssertEqual(element(app, "composer").frame.minY - pill.frame.maxY, 10, accuracy: 1)
        XCTAssertLessThanOrEqual(words(app, "You said: Notebook entry 503").frame.maxY, pill.frame.minY)
        shoot(app, "dock-end", settled: pill)
        app.swipeDown()
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        waitUntilStill(jump)
        XCTAssertEqual(jump.frame.midY, pill.frame.midY, accuracy: 1)
        XCTAssertLessThan(pill.frame.maxX, jump.frame.minX)
        shoot(app, "dock-scrolled", settled: jump)
        let visible = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'You said: Notebook entry '"))
        let anchor = try XCTUnwrap(visible.allElementsBoundByIndex.first {
            $0.isHittable && $0.frame.minY > 120 && $0.frame.minY < app.frame.midY
        })
        let label = anchor.label, y = anchor.frame.minY
        press(app.buttons["composer-field"])
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        let kept = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
        waitUntilStill(kept)
        XCTAssertEqual(kept.frame.minY, y, accuracy: 3)
        press(jump)
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("Keep going", into: app.textViews["composer-text"])
        XCTAssertTrue(pill.waitForNonExistence(timeout: 5))
        XCTAssertFalse(jump.exists)
        waitUntilStill(element(app, "composer"))
        XCTAssertEqual(element(app, "composer").frame.height, 87, accuracy: 1)
        shoot(app, "dock-typing", settled: app.textViews["composer-text"])
    }

    @MainActor func testMergedStatusNeverBorrowsTheOldDiff() throws {
        for scenario in ["later", "merged"] {
            let app = try open("Planning session", in: Self.own, "-fixture-pull", scenario)
            let status = app.buttons["session-pull-request"]
            XCTAssertTrue(eventually(15) { status.exists && status.label == "Merged, number 12" })
            let expected = scenario == "later" ? "20 lines added, 4 lines removed" : ""
            XCTAssertTrue(eventually { (status.value as? String ?? "") == expected })
            XCTAssertFalse(app.buttons["session-pull-request-step"].exists)
            shoot(app, scenario == "later" ? "dock-merged" : "dock-merged-no-changes", settled: status)
            press(status)
            XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
            let state = element(app, "pull-request-state")
            XCTAssertTrue(state.waitForExistence(timeout: 5))
            let spoken = state.label + " " + (state.value as? String ?? "")
            XCTAssertEqual(spoken.contains("new changes"), scenario == "later")
            press(app.buttons["Close"].firstMatch)
            XCTAssertTrue(eventually { status.isHittable && (status.value as? String ?? "") == expected })
            app.terminate()
        }
    }

    @MainActor func testSleepingWorkspaceStatusAtLargestText() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-asleep", "-fixture-wake-button", "-fixture-pull", "draft",
                           "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        let wake = app.buttons["session-wake"], status = app.buttons["session-pull-request"]
        XCTAssertTrue(wake.waitForExistence(timeout: 10))
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        waitUntilStill(status)
        XCTAssertLessThanOrEqual(wake.frame.maxX, status.frame.minX - 7)
        XCTAssertGreaterThanOrEqual(wake.frame.minX, 0)
        XCTAssertLessThanOrEqual(status.frame.maxX, app.frame.width)
        XCTAssertTrue(wake.isHittable && status.isHittable)
        XCTAssertTrue(status.label.contains("12"))
        let copy = app.buttons["copy-code"].firstMatch
        XCTAssertTrue(copy.exists)
        XCTAssertLessThan(copy.frame.maxX, app.frame.width - 28, "The mark touches the edge of the code")
        shoot(app, "dock-large-sleeping", settled: status)
        press(status)
        XCTAssertTrue(app.descendants(matching: .any)["pull-request-state"].firstMatch.waitForExistence(timeout: 10))
        press(app.buttons["Close"].firstMatch)
        XCTAssertTrue(wake.waitForExistence(timeout: 5))
        XCTAssertTrue((title(app).value as? String)?.contains("Asleep") == true)
        press(wake)
        XCTAssertTrue(wake.waitForNonExistence(timeout: 10))
        XCTAssertTrue(eventually { !(self.title(app).value as? String ?? "Asleep").contains("Asleep") })
    }

    @MainActor private func oneWaitingMessage() throws -> XCUIApplication {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled", "-fixture-voice")
        say("Run tests", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        say("Read results", app)
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5))
        return app
    }

    @MainActor func testOneQueuedMessageHasItsMenuOnThePill() throws {
        let app = try oneWaitingMessage()
        hold(app.buttons["queue-card"])
        for title in ["Send now", "Edit", "Copy", "Delete"] {
            XCTAssertTrue(app.buttons[title].waitForExistence(timeout: 5), title)
        }
        press(app.buttons["Edit"])
        XCTAssertTrue(eventually { app.textViews["composer-text"].value as? String == "Read results" })
        XCTAssertFalse(app.buttons["queue-card"].exists)
    }

    @MainActor func testQueueOpensWithoutEndingDictation() throws {
        let app = try oneWaitingMessage()
        press(app.buttons["composer-dictate"])
        let speech = app.staticTexts["dictation-words"], queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually { speech.exists && speech.label.hasPrefix("Yes, switch") })
        press(queue)
        XCTAssertTrue(row(app, "Read results").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["dictation-done"].isHittable)
        shoot(app, "dock-queue-voice", settled: queue)
        press(queue)
        XCTAssertTrue(row(app, "Read results").waitForNonExistence(timeout: 5))
        XCTAssertTrue(speech.label.hasPrefix("Yes, switch"))
        press(app.buttons["dictation-done"])
        XCTAssertTrue(eventually {
            let field = app.buttons["composer-field"]
            return ((field.exists ? field : app.textViews["composer-text"]).value as? String ?? "").hasPrefix("Yes, switch")
        })
    }

    @MainActor func testBlockedQueueGivesTheKeyboardRoomWhenTypingResumes() throws {
        let app = try oneWaitingMessage()
        press(app.buttons["stop"])
        XCTAssertTrue(app.buttons["resume-queue"].waitForExistence(timeout: 10))
        let queue = app.buttons["queue-card"], keyboard = app.keyboards.firstMatch
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type("Still writing", into: app.textViews["composer-text"])
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        press(queue)
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertTrue(eventually { queue.value as? String == "Expanded" })
        XCTAssertTrue(row(app, "Read results").exists)
        shoot(app, "dock-blocked-open", settled: queue)
        press(app.buttons["composer-field"])
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertTrue(eventually { queue.value as? String == "Collapsed" })
        XCTAssertFalse(row(app, "Read results").exists)
        XCTAssertEqual(app.textViews["composer-text"].value as? String, "Still writing")
        XCTAssertTrue(app.buttons["resume-queue"].isHittable)
    }

    @MainActor func testTwoPillsAndTheArrowAtStandardAndLargestText() throws {
        for (size, name) in [("UICTContentSizeCategoryL", "standard"), ("UICTContentSizeCategoryAccessibilityXXXL", "largest")] {
            let app = try open("Long session", in: Self.own, "-fixture-opening-long", "-fixture-asleep", "-fixture-wake-button",
                               "-fixture-pull", "review", "-UIPreferredContentSizeCategoryName", size)
            let wake = app.buttons["session-wake"], status = app.buttons["session-pull-request"], jump = app.buttons["jump-latest"]
            XCTAssertTrue(words(app, "You said: Notebook entry 503").waitForExistence(timeout: 15))
            XCTAssertTrue(eventually(10) { status.exists && status.label.hasPrefix("Waiting for review") })
            XCTAssertTrue(wake.waitForExistence(timeout: 5))
            app.swipeDown()
            XCTAssertTrue(jump.waitForExistence(timeout: 5))
            waitUntilStill(jump)
            for target in [wake, status, jump] {
                XCTAssertTrue(target.isHittable)
                XCTAssertGreaterThanOrEqual(target.frame.width, 44)
                XCTAssertGreaterThanOrEqual(target.frame.height, 44)
                XCTAssertEqual(target.frame.midY, jump.frame.midY, accuracy: 1)
            }
            XCTAssertGreaterThanOrEqual(wake.frame.minX, 0)
            XCTAssertEqual(status.frame.minX - wake.frame.maxX, 8, accuracy: 1)
            XCTAssertEqual(wake.label, "Wake workspace")
            XCTAssertEqual(status.label, "Waiting for review, number 12")
            if name == "standard" {
                XCTAssertLessThan(wake.frame.width, 90)
                XCTAssertGreaterThan(status.frame.width, 181)
                XCTAssertLessThan(status.frame.width, 230)
            }
            XCTAssertGreaterThanOrEqual(jump.frame.minX - status.frame.maxX, 7)
            XCTAssertLessThanOrEqual(jump.frame.maxX, app.frame.width)
            XCTAssertTrue(status.label.contains("12"))
            XCTAssertEqual(status.value as? String, "180 lines added, 3 lines removed")
            let squeezed = status.frame.width
            shoot(app, "dock-squeezed-" + name, settled: status)
            press(status)
            XCTAssertTrue(element(app, "pull-request-state").waitForExistence(timeout: 10))
            press(app.buttons["Close"].firstMatch)
            XCTAssertTrue((title(app).value as? String)?.contains("Asleep") == true)
            press(jump)
            XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
            press(wake)
            XCTAssertTrue(wake.waitForNonExistence(timeout: 10))
            if name == "standard" {
                // With the row to itself the same review can show the counts again.
                XCTAssertTrue(eventually { status.exists && status.frame.width > squeezed + 30 })
                XCTAssertTrue(eventually { status.value as? String == "20 lines added, 4 lines removed" })
                shoot(app, "dock-review-counts", settled: status)
            }
            app.terminate()
        }
    }

    @MainActor func testStoppedMessagesStayFoldedUntilTapped() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled")
        say("Read the notes", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        let messages = ["Check the table", "Add a row", "Sort the list", "Save the file", "Verify the result"]
        let card = app.buttons["queue-card"]
        for (index, text) in messages.enumerated() {
            say(text, app)
            XCTAssertTrue(eventually { card.exists && card.label.contains("\(index + 1) queued message") })
        }
        closeDockKeyboard(app)
        press(app.buttons["stop"])
        let resume = app.buttons["resume-queue"]
        XCTAssertTrue(resume.waitForExistence(timeout: 10))
        XCTAssertTrue(eventually { card.value as? String == "Collapsed" && card.label.contains("2 more") })
        let label = card.label
        var rest = label[...]
        for text in Array(messages.prefix(3)) + ["2 more", "Paused after Stop"] {
            let range = try XCTUnwrap(rest.range(of: text))
            rest = rest[range.upperBound...]
        }
        XCTAssertFalse(label.contains(messages[3]))
        XCTAssertFalse(label.contains("queued message"))
        XCTAssertFalse(row(app, messages[0]).exists)
        XCTAssertEqual(app.buttons.matching(identifier: "resume-queue").count, 1)
        shoot(app, "waiting-overflow", settled: card)
        press(card)
        XCTAssertTrue(row(app, messages[4]).waitForExistence(timeout: 5))
        XCTAssertEqual(card.value as? String, "Expanded")
        XCTAssertTrue(resume.isHittable)
        shoot(app, "waiting-expanded", settled: row(app, messages[4]))
        press(card)
        XCTAssertTrue(row(app, messages[4]).waitForNonExistence(timeout: 5))
        press(resume)
        XCTAssertTrue(message(app, messages[0]).waitForExistence(timeout: 10))
        XCTAssertFalse(message(app, messages[1]).exists)
    }

    @MainActor func testHoldingOneWaitingMessageOffersItsMenu() {
        let app = sendWithHeldFile()
        let card = app.buttons["queue-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        shoot(app, "waiting-upload", settled: card)
        hold(card)
        XCTAssertTrue(app.buttons["Copy"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Edit"].exists)
        XCTAssertFalse(app.buttons["Send now"].exists)
        press(app.buttons["Delete"])
        goes(app, "queue-card")
        XCTAssertFalse(message(app, "Check this").exists)
    }

    @MainActor func testSendNowJoinsTheRunningTurn() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-finished")
        say("Run the parity tests", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        say("Also check the iOS build", app)
        press(app.buttons["queue-card"])
        hold(row(app, "Also check the iOS build"))
        press(app.buttons["Send now"])
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Also check the iOS build").waitForExistence(timeout: 5))
        press(app.buttons["stop"])
        XCTAssertTrue(words(app, "Already finished").waitForExistence(timeout: 5))
    }

    /// The server makes a chat with its first message.
    @MainActor func testANewChatStartsWithItsFirstMessage() throws {
        let app = try open("Planning session")
        let more = app.buttons["More"].firstMatch
        @MainActor func openNewChat() {
            press(title(app))
            press(app.buttons["New chat"])
            XCTAssertTrue(app.staticTexts["new-chat-title"].waitForExistence(timeout: 5))
            for control in [title(app), more] {
                XCTAssertTrue(eventually { !control.exists || !control.isHittable })
            }
        }

        @MainActor func checkMore() {
            press(more)
            let item = app.buttons["In-between messages"].firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 5))
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.85)).tap()
            XCTAssertTrue(item.waitForNonExistence(timeout: 5))
        }

        openNewChat()
        press(app.buttons["close-new-chat"])
        checkMore()
        openNewChat()
        type("Start the parity run", into: app.textViews["workspace-draft"])
        press(app.buttons["create-workspace"])
        XCTAssertTrue(message(app, "Start the parity run").waitForExistence(timeout: 10))
        checkMore()
        press(title(app))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch
            .waitForExistence(timeout: 5), "The other chats are gone")
    }

    @MainActor private func stopRun(_ scenario: String) throws -> XCUIApplication {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-" + scenario)
        say("Check the notebook", app)
        XCTAssertTrue(message(app, "Check the notebook").waitForExistence(timeout: 10))
        press(app.buttons["stop"])
        return app
    }

    @MainActor private func editWhileWorking(_ scenario: String) throws -> XCUIApplication {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-" + scenario)
        say("Check the notebook", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        let original = message(app, "What changed in the notebook?")
        XCTAssertTrue(original.waitForExistence(timeout: 10))
        original.press(forDuration: 1)
        press(app.buttons["Edit and send again"])
        XCTAssertTrue(words(app, "Editing your message").waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.typeText(" again")
        press(app.buttons["composer-send"])
        return app
    }

    @MainActor func testAnEditGoesThroughWhileTheAnswerGrows() throws {
        let app = try editWhileWorking("writing")
        XCTAssertTrue(message(app, "again").waitForExistence(timeout: 10))
        XCTAssertFalse(words(app, "Editing your message").exists)
    }

    @MainActor func testANewerTurnLeavesTheEditInTheField() throws {
        let app = try editWhileWorking("newer")
        let original = message(app, "What changed in the notebook?")
        XCTAssertTrue(words(app, "A newer turn runs").waitForExistence(timeout: 5))
        XCTAssertFalse(words(app, "Editing your message").exists)
        XCTAssertTrue(original.exists)
        XCTAssertTrue((app.textViews["composer-text"].value as? String)?.contains("again") == true)
    }

    @MainActor func testStopDoesNotReachANewerTurn() throws {
        let app = try stopRun("newer")
        XCTAssertTrue(words(app, "A newer turn runs").waitForExistence(timeout: 5))
        XCTAssertFalse(words(app, "Stopped by you").exists)
    }

    @MainActor func testAlreadyFinishedAtTheServer() throws {
        let app = try stopRun("finished")
        XCTAssertTrue(words(app, "Already finished").waitForExistence(timeout: 5))
        XCTAssertFalse(words(app, "Stopped by you").exists)
    }

    @MainActor func testWhoStoppedTheSharedTurn() throws {
        for (scenario, line) in [("teammate", "Stopped by Maya"), ("mine", "Stopped on another device"),
                                 ("unnamed", "Stopped on another device")] {
            let app = try open("Planning session", in: Self.own, "-fixture-stop-" + scenario)
            XCTAssertTrue(words(app, line).waitForExistence(timeout: 10))
            XCTAssertFalse(words(app, "Stopped by you").exists)
            app.terminate()
        }
    }

    @MainActor func testWorkspaceDetailsFromChat() throws {
        let app = try open("Planning session")
        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        press(app.buttons["Workspace details"].firstMatch)
        let branch = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Branch'")).firstMatch
        XCTAssertTrue(branch.waitForExistence(timeout: 5))
        XCTAssertTrue(words(app, "Repository").exists)
        shoot(app, "workspace-details", settled: branch)
        press(branch)
        press(app.navigationBars["Workspace"].buttons.firstMatch)
        XCTAssertTrue(branch.waitForNonExistence(timeout: 5))
    }

    @MainActor func testClosedChatsKeepUnknownDatesBelowKnownClosures() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-closed-dates")
        press(title(app))
        press(app.buttons["All chats"].firstMatch)
        let closed = app.buttons["closed-chats"].firstMatch
        XCTAssertTrue(closed.waitForExistence(timeout: 5))
        XCTAssertTrue(closed.label.contains("2"))
        shoot(app, "chats-and-count", settled: closed)
        press(closed)
        let known = words(app, "Try the glass bar"), old = words(app, "Icon sizes")
        XCTAssertTrue(known.waitForExistence(timeout: 5) && old.waitForExistence(timeout: 5))
        XCTAssertTrue(known.label.contains("Closed yesterday"), known.label)
        XCTAssertTrue(old.label.contains("Today") && !old.label.contains("Closed"), old.label)
        XCTAssertLessThan(known.frame.minY, old.frame.minY)
        shoot(app, "closed-chats", settled: known)
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("glass")
        XCTAssertTrue(old.waitForNonExistence(timeout: 5))
        press(known)
        XCTAssertTrue(app.staticTexts["Closed"].firstMatch.waitForExistence(timeout: 5))
    }

    @MainActor func testStopWaitsForTheWorker() throws {
        let app = try stopRun("pending")
        XCTAssertTrue(words(app, "Stopping…").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].exists)
        let line = app.descendants(matching: .any)["session-live"].firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(line.label.contains("Stopping…"), line.label)
        XCTAssertEqual(app.buttons["stop"].label, "Stopping")
        shoot(app, "dock-stop-progress", settled: line)
        let picture = XCTAttachment(screenshot: app.screenshot())
        picture.name = "Stopping in the activity line"
        picture.lifetime = .keepAlways
        add(picture)
        XCTAssertFalse(app.buttons["stop"].isEnabled)
        XCTAssertFalse(words(app, "Stopped by you").exists)
    }

    @MainActor func testFinishedBeforeStop() throws {
        let app = try stopRun("completed")
        XCTAssertTrue(words(app, "Already finished").waitForExistence(timeout: 5))
        XCTAssertFalse(words(app, "Stopped by you").exists)
        XCTAssertFalse(app.buttons["stop"].exists)
    }

    @MainActor func testStopCouldNotLeave() throws {
        let app = try stopRun("offline")
        XCTAssertTrue(words(app, "Stop wasn't sent").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].isEnabled)
        XCTAssertFalse(app.buttons["check-stop"].exists)
    }

    @MainActor func testStopCannotConnectAfterTheQueueRead() throws {
        let app = try stopRun("disconnected")
        XCTAssertTrue(words(app, "Stop wasn't sent").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].isEnabled)
        XCTAssertFalse(app.buttons["check-stop"].exists)
    }

    @MainActor func testFailedTurnKeepsTwoWaitingMessagesBehindOneError() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-dock-failure")
        say("Run checks", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        say("Review the results", app)
        say("Update the notes", app)
        let queue = app.buttons["queue-card"], link = app.buttons["waiting-messages"]
        XCTAssertTrue(eventually { queue.exists && queue.label == "2 queued messages" })
        closeDockKeyboard(app)
        press(app.buttons["opening-event"])
        XCTAssertTrue(eventually(10) { link.exists && link.label.contains("The agent stopped") && link.label.contains("2 messages wait") })
        XCTAssertEqual(app.buttons.matching(identifier: "waiting-messages").count, 1)
        XCTAssertFalse(queue.exists || app.buttons["resume-queue"].exists)
        XCTAssertTrue(app.buttons["trouble-act"].isHittable)
        shoot(app, "dock-agent-waiting", settled: link)
        press(link)
        XCTAssertTrue(row(app, "Review the results").waitForExistence(timeout: 5))
        XCTAssertTrue(row(app, "Update the notes").exists)
        XCTAssertFalse(link.exists || app.buttons["trouble-act"].exists)
        press(queue)
        XCTAssertTrue(eventually { link.exists && link.label.contains("2 messages wait") })
        XCTAssertFalse(queue.exists)
        press(link)
        XCTAssertTrue(row(app, "Update the notes").waitForExistence(timeout: 5))
        press(app.buttons["composer-field"])
        XCTAssertTrue(eventually { app.showsKeyboard && link.exists && !queue.exists })
    }

    @MainActor func testAnUnconfirmedStopKeepsAccessToQueuedMessages() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-lost")
        say("Run checks", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        say("Review the results", app)
        say("Then update the notes", app)
        let queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually { queue.exists && queue.label == "2 queued messages" })
        closeDockKeyboard(app)
        press(app.buttons["stop"])
        let waiting = app.buttons["waiting-messages"]
        XCTAssertTrue(waiting.waitForExistence(timeout: 10))
        XCTAssertTrue(waiting.label.contains("2 messages wait"))
        XCTAssertFalse(queue.exists)
        shoot(app, "dock-stop-waiting", settled: waiting)
        press(waiting)
        XCTAssertTrue(row(app, "Review the results").waitForExistence(timeout: 5))
        XCTAssertTrue(row(app, "Then update the notes").exists)
        XCTAssertFalse(app.buttons["check-stop"].exists)
        press(queue)
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        press(app.buttons["check-stop"])
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 5))
    }

    @MainActor func testCheckAfterLostStop() throws {
        let app = try stopRun("lost")
        press(app.buttons["check-stop"])
        XCTAssertTrue(app.buttons["check-stop"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(words(app, "Stopping…").waitForExistence(timeout: 5))
    }
}

extension SessionFlowTests {
    // MARK: Answering

    @MainActor func testARedactedCommandCanOnlyBeAllowedOnceOrDenied() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-redacted-command")
        XCTAssertTrue(app.buttons["ask-allow"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["ask-more"].exists)
        press(app.buttons["ask-deny"])
        goes(app, "ask-approval")
    }

    @MainActor func testAllowForThisChatOnReturning() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-repeat-approval")
        press(app.buttons["ask-more"])
        press(app.buttons["Allow all commands in this chat"])
        goes(app, "ask-approval")
        choose("Planning session", app)
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 10))
        choose("Needs you", app)
        XCTAssertTrue(element(app, "ask-question").waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "ask-approval").exists)
        app.terminate()
        let fresh = try open("Needs you", in: Self.own, "-fixture-repeat-approval")
        XCTAssertTrue(element(fresh, "ask-approval").waitForExistence(timeout: 10))
    }

    @MainActor func testAnotherWritersCodexPlanOnlyAppearsInTheDock() throws {
        let app = try open("Plan review", in: Self.own, "-fixture-their-turn", "-fixture-codex-plan", UUID().uuidString)
        XCTAssertTrue(element(app, "ask-plan").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["plan-approve"].exists || app.buttons["plan-reject"].exists || app.buttons["plan-record"].exists)
        say("Move on", app)
        goes(app, "ask-plan", within: 10)
        XCTAssertTrue(app.buttons["plan-record"].waitForExistence(timeout: 10))
    }

    @MainActor func testCodexPlanApprovalSurvivesRelaunch() throws {
        try decide("plan-approve", expecting: "Plan approved")
    }

    @MainActor func testCodexPlanRejectionSurvivesRelaunch() throws {
        try decide("plan-reject", expecting: "Plan rejected")
    }

    @MainActor private func decide(_ button: String, expecting decision: String) throws {
        let id = UUID().uuidString
        let app = try open("Plan review", in: Self.own, "-fixture-codex-plan", id)
        XCTAssertTrue(element(app, "ask-plan").waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["plan-record"].exists)
        press(app.buttons[button])
        goes(app, "ask-plan", within: 10)
        let card = app.buttons["plan-record"]
        XCTAssertTrue(eventually(10) { card.exists && card.label.contains(decision) })
        app.terminate()
        let fresh = try open("Plan review", in: Self.own, "-fixture-codex-plan", id)
        let kept = fresh.buttons["plan-record"]
        XCTAssertTrue(kept.waitForExistence(timeout: 10))
        XCTAssertEqual(kept.label, decision)
        XCTAssertFalse(element(fresh, "ask-plan").exists)
        shoot(fresh, "session-61-\(button)", settled: kept)
        press(kept)
        XCTAssertTrue(fresh.navigationBars["Plan"].waitForExistence(timeout: 5))
        let step = fresh.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Use the run stream.'")).firstMatch
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        XCTAssertTrue(words(fresh, "One loader for working rows").exists)
        XCTAssertFalse(fresh.buttons["plan-approve"].exists || fresh.buttons["plan-reject"].exists)
    }

    @MainActor func testACodexPlanWithoutALocalDecisionOnlyShowsItsTitle() throws {
        let app = try open("Plan review", in: Self.own, "-fixture-codex-plan", UUID().uuidString, "-fixture-later-message")
        let record = app.buttons["plan-record"]
        XCTAssertTrue(record.waitForExistence(timeout: 10))
        XCTAssertTrue(record.label.contains("One loader for working rows"))
        XCTAssertFalse(record.label.contains("approved") || record.label.contains("rejected"))
        XCTAssertFalse(element(app, "ask-plan").exists)
        shoot(app, "session-61-unknown", settled: record)
    }

    @MainActor func testAPlanIsApproved() throws {
        let app = try open("Plan review")
        XCTAssertTrue(element(app, "ask-plan").waitForExistence(timeout: 10))
        press(app.buttons["plan-approve"])
        goes(app, "ask-plan", within: 10)
    }

    @MainActor func testChangeAndSubmitAnAnswer() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-answer-choice")
        let first = option(app, "Vitest"), second = option(app, "Jest")
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertTrue(first.isSelected && !second.isSelected)
        press(second)
        XCTAssertTrue(eventually { second.isSelected && !first.isSelected })
        shoot(app, "question-choice", settled: second)
        press(app.buttons["ask-send"])
        goes(app, "ask-question")
    }

    @MainActor func testSkipAnEmptySecret() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-skip-secret")
        let input = app.secureTextFields["ask-secret"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        XCTAssertEqual(input.placeholderValue, "Key or password")
        XCTAssertFalse(app.buttons["ask-send"].isEnabled)
        press(input)
        XCTAssertTrue(eventually { app.showsKeyboard })
        shoot(app, "secret-placeholder", settled: input)
        press(app.buttons["ask-skip"])
        goes(app, "ask-question")
    }

    @MainActor func testDeclineToolFieldsAtLargestSize() throws {
        let app = try open(nil, in: Self.own, "-fixture-decline-form",
                           "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        press(title(app))
        // At this size the menu loads the last chats only as they scroll into view.
        let menu = app.collectionViews.firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        let chat = menu.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Needs you'")).firstMatch
        for _ in 0..<6 where !chat.exists || !chat.isHittable { menu.swipeUp(velocity: .slow) }
        XCTAssertTrue(chat.label.hasPrefix("Needs you"))
        press(chat)
        XCTAssertTrue(menu.waitForNonExistence(timeout: 5), "The menu stayed open")
        let decline = app.buttons["ask-decline"]
        XCTAssertTrue(decline.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(decline.frame.height, 44)
        shoot(app, "tool-fields-large", settled: decline)
        let rows = app.scrollViews["ask-rows"].firstMatch
        XCTAssertTrue(rows.waitForExistence(timeout: 5))
        let note = app.textFields.matching(NSPredicate(format: "label == 'Note' OR placeholderValue == 'Optional'")).firstMatch
        for _ in 0..<8 where !note.isShown { rows.swipeUp(velocity: .slow) }
        XCTAssertTrue(note.isShown)
        XCTAssertEqual(note.placeholderValue, "Optional")
        shoot(app, "tool-fields-large-optional", settled: note)
        type("Follow up", into: note)
        XCTAssertTrue(eventually { app.showsKeyboard && note.isHittable && decline.isHittable })
        waitUntilStill(rows)
        XCTAssertGreaterThanOrEqual(rows.frame.height, note.frame.height)
        shoot(app, "tool-fields-large-active", settled: decline)
        for _ in 0..<4 where note.isShown { rows.swipeDown(velocity: .slow) }
        XCTAssertTrue(eventually { !note.isShown && app.showsKeyboard })
        for _ in 0..<8 where !note.isShown { rows.swipeUp(velocity: .slow) }
        XCTAssertTrue(note.isShown && app.showsKeyboard && decline.isHittable)
        XCTAssertEqual(note.value as? String, "Follow up")
        XCTAssertLessThanOrEqual(decline.frame.maxY, app.keyboards.firstMatch.frame.minY)
        press(decline)
        goes(app, "ask-question")
    }

    @MainActor func testFillAndSubmitToolFields() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-answer-form")
        let menu = app.buttons["ask-menu"], send = app.buttons["ask-send"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        XCTAssertEqual(menu.value as? String, "Web")
        let fields = app.textFields.matching(identifier: "ask-field")
        let field = fields.firstMatch
        XCTAssertEqual(field.placeholderValue, "Required")
        let note = fields.element(boundBy: 1)
        XCTAssertEqual(note.placeholderValue, "Optional")
        shoot(app, "tool-fields-empty", settled: menu)
        XCTAssertTrue(field.readsWellOnGlass, "The required prompt needs 4.5:1 contrast")
        XCTAssertTrue(note.readsWellOnGlass, "The optional prompt needs 4.5:1 contrast")
        XCTAssertFalse(send.isEnabled)
        press(menu)
        press(app.buttons["Mobile"].firstMatch)
        XCTAssertTrue(eventually { menu.value as? String == "Mobile" })
        type("Improve search", into: field)
        XCTAssertTrue(eventually { send.isEnabled })
        shoot(app, "tool-fields", settled: send)
        press(send)
        goes(app, "ask-question")
    }

    /// The agent waits for an approval and an answer, which come through the live connection.
    @MainActor func testAnApprovalAndAQuestionAreAnswered() throws {
        let app = try open("Needs you")
        let allow = app.buttons["ask-allow"], send = app.buttons["ask-send"]
        for _ in 1...2 {
            XCTAssertTrue(eventually(10) { allow.exists || send.exists }, "Nothing asks")
            XCTAssertFalse(app.buttons["session-pull-request"].exists)
            XCTAssertFalse(app.buttons["queue-card"].exists)
            let button = allow.exists ? allow : send
            press(button)
            XCTAssertTrue(button.waitForNonExistence(timeout: 10), "The card stays")
        }
        XCTAssertFalse(allow.exists || send.exists)
    }

    @MainActor func testAnotherWritersFinishedPlanLeavesTheMessageField() throws {
        let app = try open("Plan review", in: Self.own, "-fixture-their-turn", "-fixture-written-plan")
        let card = element(app, "ask-plan")
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["plan-approve"].exists || app.buttons["plan-reject"].exists)
        XCTAssertTrue(app.buttons["composer-field"].exists || app.textViews["composer-text"].exists)
        shoot(app, "shared-plan-writing", settled: card)
        say("Continue with the rows", app)
        XCTAssertTrue(message(app, "Continue with the rows").waitForExistence(timeout: 10))
        goes(app, "ask-plan", within: 10)
    }

    @MainActor func testAnApprovalAnsweredElsewhereShowsTheNotice() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-permission-elsewhere")
        press(app.buttons["ask-allow"])
        XCTAssertTrue(words(app, "Answered on another device").waitForExistence(timeout: 5))
        goes(app, "ask-approval")
    }

    @MainActor func testMissingQuestionReturnsWordsInsteadOfSendingANewMessage() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-lost-question")
        XCTAssertTrue(words(app, "Which route?").waitForExistence(timeout: 10))
        say("the coast", app)
        goes(app, "ask-question")
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        XCTAssertTrue(eventually(10) { app.textViews["composer-text"].value as? String == "the coast" })
        XCTAssertFalse(message(app, "Answering your question").exists)
    }

    @MainActor func testAnExpiredQuestionReturnsBothAnswersToTheField() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-question-expired")
        XCTAssertTrue(element(app, "ask-question").waitForExistence(timeout: 10))
        say("Vitest", app)
        XCTAssertTrue(words(app, "Which suite?").waitForExistence(timeout: 5))
        say("Parity", app)
        XCTAssertTrue(words(app, "Too late, it has ended").waitForExistence(timeout: 5))
        goes(app, "ask-question")
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        XCTAssertTrue(eventually(5) { app.textViews["composer-text"].value as? String == "Vitest\nParity" })
    }

    @MainActor func testOnlyTheActingUserCanAnswerTheSharedQuestion() throws {
        var app = try open("Needs you", in: Self.own, "-fixture-their-turn")
        let card = element(app, "ask-question")
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Which runner should the parity tests use?"].exists)
        XCTAssertEqual(card.buttons.count, 0)
        XCTAssertFalse(app.buttons["ask-send"].exists)
        shoot(app, "shared-question-reading", settled: card)
        app.terminate()

        app = try open("Needs you", in: Self.own, "-fixture-my-turn")
        let send = app.buttons["ask-send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        press(send)
        goes(app, "ask-question", within: 10)
    }

    // MARK: Reading

    @MainActor private func retryShortChat(_ retry: (XCUIApplication, XCUIElement) -> Void) throws {
        let app = try open("Planning session", in: Self.own, "-fixture-chat-retry")
        let saved = words(app, "The notebook now has a summary.")
        XCTAssertTrue(saved.waitForExistence(timeout: 10))
        choose("Plan review", app)
        XCTAssertTrue(saved.waitForNonExistence(timeout: 5))
        choose("Planning session", app)
        let notice = app.buttons["Not up to date"].firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 10))
        XCTAssertTrue(saved.isHittable)
        retry(app, notice)
        XCTAssertTrue(words(app, "Two checks passed.").waitForExistence(timeout: 8), "The retry didn't bring the changed answer")
        XCTAssertTrue(notice.waitForNonExistence(timeout: 5))
        XCTAssertFalse(saved.exists)
    }

    @MainActor func testTappingAShortStaleChatBringsTheNews() throws {
        try retryShortChat { _, notice in press(notice) }
    }

    @MainActor func testPullingAShortStaleChatBringsTheNews() throws {
        try retryShortChat { app, _ in
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.82))
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3)
        }
    }

    @MainActor func testPullingFromTheTopOfAShortStaleChat() throws {
        try retryShortChat { app, _ in
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.21))
            start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.90)))
        }
    }

    @MainActor func testInBetweenMessagesMoveIntoStepsAcrossChats() throws {
        let app = try open("Planning session")
        let note = element(app, "agent-words"), question = message(app, "What changed in the notebook?")
        XCTAssertTrue(note.waitForExistence(timeout: 10))
        XCTAssertTrue(element(app, "answer").waitForExistence(timeout: 10))
        goes(app, "news-loader")
        waitUntilStill(question)
        let top = question.frame.minY
        let more = app.buttons["More"].firstMatch, toggle = app.buttons["In-between messages"].firstMatch
        press(more)
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        shoot(app, "session-in-between-on", settled: toggle)
        press(toggle)
        XCTAssertTrue(note.waitForNonExistence(timeout: 5))
        XCTAssertTrue(element(app, "answer").exists)
        XCTAssertEqual(question.frame.minY, top, accuracy: 1)
        press(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-'")).firstMatch)
        XCTAssertTrue(app.buttons["step-plan-2"].waitForExistence(timeout: 5))
        shoot(app, "session-152-in-between-steps")
        press(app.buttons["Close"].firstMatch)

        choose("Plan review", app)
        XCTAssertTrue(message(app, "Plan how to add").waitForExistence(timeout: 5))
        XCTAssertFalse(note.exists)
        press(more)
        shoot(app, "session-in-between-off", settled: toggle)
        press(toggle)
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        choose("Planning session", app)
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        XCTAssertTrue(note.exists)
    }

    @MainActor func testViewerReadsTheQuestionThenItsAnswer() throws {
        let app = try open("Needs you", in: Self.readOnly, "-fixture-viewer-question")
        XCTAssertTrue(app.staticTexts["View only"].waitForExistence(timeout: 10))
        let prompt = "Which runner should the parity tests use?"
        let card = element(app, "ask-question")
        XCTAssertTrue(card.waitForExistence(timeout: 10), "The agent’s question is missing")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", prompt)).count, 1)
        XCTAssertTrue(app.staticTexts["Vitest Recommended"].exists && app.staticTexts["Jest"].exists)
        XCTAssertTrue(app.staticTexts["Matches the rest of the repo."].exists)
        XCTAssertTrue(card.buttons.count == 0 && !element(app, "composer").exists)
        XCTAssertTrue((title(app).value as? String ?? "").hasSuffix("Needs you, Needs you"))
        XCTAssertGreaterThan(card.frame.midY, app.frame.midY)
        shoot(app, "session-158-question", settled: card)
        try audit(app, from: card)

        choose("Planning session", app)
        XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 5))
        goes(app, "ask-question")
        choose("Needs you", app)
        XCTAssertTrue(element(app, "answered-questions").waitForExistence(timeout: 10))
        goes(app, "ask-question")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS 'Vitest'", prompt)).count, 1)
        XCTAssertFalse((title(app).value as? String ?? "").hasSuffix("Needs you, Needs you"))
        shoot(app, "session-158-answered")
    }

    @MainActor func testViewerReadsTheApprovalWithoutActions() throws {
        let app = try open("Needs you", in: Self.readOnly, "-fixture-viewer-approval")
        let card = element(app, "ask-approval")
        XCTAssertTrue(card.waitForExistence(timeout: 10), "The command awaiting approval is missing")
        XCTAssertTrue(app.staticTexts["pnpm test:parity"].exists)
        XCTAssertTrue(card.buttons.count == 0 && !element(app, "composer").exists)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-'")).firstMatch.exists)
        shoot(app, "session-158-approval", settled: card)
    }

    @MainActor func testViewerOpensTheWholePlan() throws {
        let app = try open("Plan review", in: Self.readOnly)
        XCTAssertTrue(element(app, "ask-plan").waitForExistence(timeout: 10), "The plan is missing")
        XCTAssertFalse(element(app, "composer").exists || app.buttons["plan-approve"].exists || app.buttons["plan-reject"].exists)
        shoot(app, "session-158-plan")
        press(app.buttons["plan-open"])
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["plan-approve"].exists || app.buttons["plan-reject"].exists || app.buttons["plan-more"].exists)
        shoot(app, "session-158-plan-sheet")
    }

    @MainActor func testWhatYouMayOnlyRead() throws {
        var app = try open("Plan review", in: Self.readOnly)
        XCTAssertTrue(app.staticTexts["View only"].waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "Plan").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["plan-approve"].exists)
        XCTAssertFalse(element(app, "composer").exists)
        app.terminate()

        app = try open("Planning session", in: Self.archived)
        XCTAssertTrue(app.staticTexts["Archived"].waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "composer").exists)
        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        XCTAssertTrue(app.buttons["Workspace details"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Archive"].exists, "It is archived already")
        app.terminate()

        // A workspace that needs a newer app, in both ways the server says so.
        for id in ["77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"] {
            app = try open("Planning session", in: id)
            XCTAssertTrue(app.staticTexts["Not available in this version"].waitForExistence(timeout: 10))
            XCTAssertTrue(message(app, "What changed in the notebook?").waitForExistence(timeout: 5))
            XCTAssertFalse(element(app, "composer").exists)
            app.terminate()
        }
    }

    @MainActor func testTheLastWordsStayWhenTheConnectionBreaks() throws {
        let app = try open("Needs you", in: Self.own, "-fixture-live-rows")
        let answer = words(app, "Both checks passed.")
        XCTAssertTrue(answer.waitForExistence(timeout: 10), "The live answer never arrived")
        XCTAssertFalse(answer.waitForNonExistence(timeout: 22), "The old history took back the end of the answer")
    }

    /// A link to the workspace you are in, and its row in Home, lead back to the chat you looked at last.
    @MainActor func testTheChatYouLookedAtLastOpensAgain() throws {
        let app = try open("Long session", in: Self.readOnly)
        let last = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Notebook entry 503'")).firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        // Twice to the same workspace, then to another one and back. `app.open` would start the app anew on iOS 27.
        for workspace in [Self.readOnly, Self.readOnly, Self.own, Self.readOnly, Self.own, Self.readOnly] {
            XCUIDevice.shared.system.open(try link(workspace))
            RunLoop.current.run(until: Date().addingTimeInterval(1))
            XCTAssertTrue(element(app, "session-timeline").waitForExistence(timeout: 10), "The link didn’t lead to a chat")
            XCTAssertEqual(last.waitForExistence(timeout: workspace == Self.readOnly ? 10 : 0), workspace == Self.readOnly)
        }
        press(app.navigationBars.firstMatch.buttons.element(boundBy: 0))
        let row = app.buttons["workspace-" + Self.readOnly]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        press(row)
        XCTAssertTrue(last.waitForExistence(timeout: 10), "Home opened another chat")
    }

    /// Two megabytes from one step open, and the chat goes on working.
    @MainActor func testAHugeOutputOpens() throws {
        let app = try open("Output sample", in: Self.readOnly)
        press(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'work-'")).firstMatch)
        press(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'step-'")).firstMatch)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'copy-'")).firstMatch.waitForExistence(timeout: 15),
                      "The output didn’t open")
        press(app.buttons["Close"].firstMatch)
        XCTAssertTrue(eventually { self.title(app).isHittable })
    }

    /// Back, the title and "⋯" stay in reach at the largest text size, and the workspace's own pages open from there.
    @MainActor func testTheBarAtTheLargestTextSize() throws {
        let app = try open("Planning session", in: Self.readOnly, "-UIPreferredContentSizeCategoryName",
                           "UICTContentSizeCategoryAccessibilityXXXL")
        let back = app.navigationBars.firstMatch.buttons.element(boundBy: 0), more = app.buttons["More"].firstMatch
        for button in [back, title(app), more] {
            XCTAssertTrue(button.isHittable && app.frame.contains(button.frame), button.label)
            // iOS 26 draws a bar's buttons 36 high and keeps their touch at 44.
            XCTAssertGreaterThanOrEqual(min(button.frame.width, button.frame.height), 36, button.label)
        }
        press(more)
        openDetailsMenu(app)
        let details = app.buttons["Workspace details"]
        for _ in 0..<4 where !details.isHittable { app.collectionViews.firstMatch.swipeUp() }
        press(details)
        XCTAssertTrue(element(app, "workspace-details").waitForExistence(timeout: 5))
        press(app.buttons["Close"].firstMatch)
        press(title(app))
        let long = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Long session'")).firstMatch
        XCTAssertTrue(long.waitForExistence(timeout: 5))
        for _ in 0..<4 where !long.isHittable { app.collectionViews.firstMatch.swipeUp() }
        press(long)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Notebook entry 503'")).firstMatch
            .waitForExistence(timeout: 10))
        press(back)
        XCTAssertTrue(app.buttons["workspace-" + Self.readOnly].waitForExistence(timeout: 10), "Back leads to Home")
    }
}
