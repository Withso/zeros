import XCTest

/// The cards above the message field, each on its own page (`-asks-lab`): a picture of every frame, named by its number on
/// the board, and every button pressed once against a real desk whose workspace is scripted.
final class SessionAsksLabTests: SessionAsksCase {
    // MARK: Questions

    @MainActor func testQuestions() throws {
        var app = open("45", "ask-question", picture: "send-answer")
        press(option(app, "Agent mark"))
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("46", "ask-question", picture: "several-answers")
        press(option(app, "Chat title"))
        XCTAssertEqual(app.buttons["ask-send"].label, "Send 4 answers")
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("47", "ask-question-small", picture: "small-question", keyboard: true)
        // Composer 83 draws the same.
        keep(app, "composer-83", "small-question")
        press(app.buttons["lab-send"])
        goes(app, "ask-question-small")
        XCTAssertEqual(outgoing(app), [], "Your words were the answer and no message")

        app = open("48", "ask-back", picture: "several-questions")
        try audit(app)
        press(app.buttons["ask-back"])
        press(option(app, "Agent mark"))
        press(app.buttons["ask-next"])
        press(option(app, "Show no mark at all"))
        press(app.buttons["ask-next"])
        press(option(app, "No, leave them"))
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("49", "ask-secret", picture: "secret")
        let secret = app.secureTextFields["ask-secret"].firstMatch
        XCTAssertEqual(secret.placeholderValue, "Key or password")
        let input = String(UUID().uuidString.prefix(6))
        type(input, into: secret)
        let eye = app.buttons["ask-secret-eye"]
        press(eye)
        XCTAssertTrue(eventually { eye.label == "Hide what you wrote" && secret.exists })
        XCTAssertFalse(app.textFields["ask-secret"].exists)
        XCTAssertFalse((secret.value as? String ?? "").contains(input))
        press(eye)
        XCTAssertTrue(eventually { eye.label == "Show what you wrote" && secret.isHittable })
        XCTAssertTrue(app.buttons["ask-send"].isEnabled)
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("50", "ask-menu", picture: "form")
        press(app.buttons["ask-menu"])
        press(app.buttons["Mac"])
        press(app.buttons["ask-send"])
        goes(app, "ask-question")
        app = open("50", "ask-decline")
        press(app.buttons["ask-decline"])
        goes(app, "ask-question")

        app = open("51", "ask-skip", picture: "skips-by-itself")
        press(app.buttons["ask-skip"])
        goes(app, "ask-question")

        app = open("65", "ask-allow")
        press(app.buttons["ask-allow"])
        says(app, "Answered on another device", picture: "65", "answered-elsewhere")
        goes(app, "ask-question")

        _ = open("67", "answered-questions", picture: "answered-questions")
    }

    // MARK: Approvals

    @MainActor func testApprovals() throws {
        var app = open("52", "ask-approval", picture: "run-command")
        press(app.buttons["ask-allow"])
        goes(app, "ask-approval")

        app = open("53", "ask-more")
        try audit(app)
        press(app.buttons["ask-more"])
        let rule = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Always allow this command'")).firstMatch
        XCTAssertTrue(rule.waitForExistence(timeout: 5))
        shoot(app, "53", "more-ways")
        press(rule)
        goes(app, "ask-approval")

        app = open("54", "ask-lines", picture: "apply-changes")
        press(app.buttons["App/Design/PuzzleGlyph.swift"])
        XCTAssertTrue(words(app, "Removed: case .agent1: 0").waitForExistence(timeout: 5), "The second file shows its lines")
        press(app.buttons["ask-more"])
        press(app.buttons["Allow for this project"])
        goes(app, "ask-approval")

        app = open("55", "ask-approval", picture: "connected-tool")
        press(app.buttons["ask-deny"])
        goes(app, "ask-approval")

        app = open("56", "ask-page", picture: "sign-in-page")
        press(app.buttons["ask-open"])
        says(app, "https://linear.app/oauth/authorize")
        goes(app, "ask-page")
        app = open("56", "ask-leave")
        press(app.buttons["ask-leave"])
        goes(app, "ask-page")

        app = open("57", "ask-approval", picture: "write-outside")
        XCTAssertFalse(app.buttons["ask-more"].exists, "It is allowed once or not at all")
        press(app.buttons["ask-allow"])
        goes(app, "ask-approval")

        app = open("62", "ask-approval", picture: "two-approvals")
        press(app.buttons["ask-more"])
        press(app.buttons["Allow all commands in this chat"])
        XCTAssertTrue(words(app, "pnpm test:ios").waitForExistence(timeout: 5), "The second one comes to the front")
        press(app.buttons["ask-deny"])
        goes(app, "ask-approval")

        _ = open("63", "ask-approval", picture: "answer-on-its-way")

        app = open("64", "ask-again", picture: "answer-did-not-arrive")
        press(app.buttons["ask-again"])
        goes(app, "ask-approval")

        app = open("65-late", "ask-allow")
        press(app.buttons["ask-allow"])
        says(app, "Too late, it has ended", picture: "65", "too-late")

        app = open("66", "ask-mac-only", picture: "only-on-the-mac")
        XCTAssertFalse(app.buttons["ask-allow"].exists || app.buttons["ask-deny"].exists)
    }

    // MARK: Plans

    @MainActor func testPlans() throws {
        var app = open("58", "ask-plan", picture: "plan")
        try audit(app)
        press(app.buttons["plan-more"])
        press(app.buttons["Implement in new chat"])
        says(app, "Implement the attached approved plan.")
        press(app.buttons["plan-more"])
        press(app.buttons["Copy plan"])
        press(app.buttons["plan-approve"])
        goes(app, "ask-plan")

        app = open("59", "plan-open")
        press(app.buttons["plan-open"])
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
        shoot(app, "59", "plan-page")
        press(app.shownButton("plan-reject"))
        XCTAssertTrue(app.navigationBars["Plan"].waitForNonExistence(timeout: 5))
        goes(app, "ask-plan")

        app = open("60", "ask-plan-small", picture: "approve-with-note", keyboard: true)
        press(app.buttons["plan-approve"])
        goes(app, "ask-plan-small")
        let note = "good, but do the pull to refresh in the same go"
        XCTAssertTrue(eventually { self.outgoing(app) == [note] }, "The note goes to the agent")

        app = open("61", "plan-record", picture: "plan-records")
        press(app.buttons.matching(identifier: "plan-record").firstMatch)
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
    }

    // MARK: Sending and the queue

    private let ask = "use the run stream loader for working rows, and match the timing of the Mac"

    @MainActor func testWaitingTimer() {
        for large in [false, true] {
            let app = XCUIApplication()
            app.launchArguments = ["-asks-lab", "waiting-timer"]
            if large { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"] }
            app.launchForTest()
            let card = app.buttons["waiting-card"]
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            XCTAssertTrue(card.isHittable)
            XCTAssertTrue(card.label.contains("Check the notes") && card.label.contains("Waiting for the workspace"))
            XCTAssertGreaterThanOrEqual(card.frame.height, 44)
            shoot(app, large ? "waiting-timer-largest" : "waiting-timer", settled: card)
            app.terminate()
        }
    }

    @MainActor func testSending() {
        _ = open("86", "lab-outgoing", picture: "sent")
        for (frame, name) in [("87", "workspace-starts"), ("88", "workspace-is-made"), ("89", "offline"), ("90", "one-waits"),
                              ("99", "zeros-is-updated"), ("148", "creator-has-to-connect")] {
            _ = open(frame, "queue-card", picture: name)
        }
        for (frame, name, button) in [("95", "not-sure-it-arrived", "check-send"), ("96", "not-sent", "retry-send"),
                                      ("97", "choose-an-agent", "choose-agent"),
                                      ("125", "workspace-did-not-start", "retry-send")] {
            let app = open(frame, button, picture: name)
            press(app.buttons[button])
            if frame == "97" { press(app.buttons["Opus 5.6"]) }
            goes(app, "queue-card")
            XCTAssertTrue(eventually { self.outgoing(app) == [self.ask] }, "\(frame): the message is on its way")
        }

        var app = open("98", "queue-card", picture: "queue-is-full", keyboard: true)
        XCTAssertFalse(app.buttons["lab-send"].isEnabled, "No room for one more")

        app = open("147", "trouble-act", picture: "iphone-is-full")
        press(app.buttons["trouble-act"])
        goes(app, "trouble-card")
        XCTAssertTrue(eventually { self.outgoing(app).count == 1 }, "It is sent once there is room")
    }

    @MainActor func testQueue() throws {
        let first = "also update the gallery", second = "then open a pull request"
        let third = "and write one line for the release notes"
        var app = open("91", "queue-card")
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, third).waitForExistence(timeout: 5))
        shoot(app, "91", "queue-open")
        try audit(app)
        row(app, third).swipeLeft()
        press(app.buttons["Delete"])
        XCTAssertTrue(row(app, third).waitForNonExistence(timeout: 5))
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, second).waitForNonExistence(timeout: 5), "A tap on the head closes the card")

        app = open("92", "queue-card")
        press(app.buttons["queue-card"])
        hold(row(app, second))
        XCTAssertTrue(app.buttons["Send now"].waitForExistence(timeout: 5))
        shoot(app, "92", "queue-menu")
        press(app.buttons["Send now"])
        XCTAssertTrue(eventually { self.outgoing(app) == [second] }, "It goes to the agent at work")
        XCTAssertFalse(row(app, second).exists)

        app = open("93", "lab-editing", picture: "change-a-message", keyboard: true)
        press(app.buttons["lab-send"])
        goes(app, "lab-editing")
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, second + " as a draft").waitForExistence(timeout: 5), "The change is kept")

        app = open("94", "queue-card")
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, third).waitForExistence(timeout: 5))
        row(app, third).press(forDuration: 0.5, thenDragTo: row(app, second), withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(eventually { self.row(app, third).frame.minY < self.row(app, second).frame.minY },
                      "The dragged message moved up")
        shoot(app, "94", "queue-order")
        hold(row(app, second))
        press(app.buttons["Move to the top"])
        XCTAssertTrue(eventually { self.row(app, second).frame.minY < self.row(app, first).frame.minY })
        hold(row(app, second))
        press(app.buttons["Edit"])
        XCTAssertTrue(element(app, "lab-editing").waitForExistence(timeout: 5))
        XCTAssertEqual(element(app, "lab-field").value as? String, second)
        press(app.buttons["lab-cancel-edit"])
        goes(app, "lab-editing")
    }

    // MARK: Stopping

    @MainActor func testStopping() throws {
        var app = open("100", "stop", picture: "stop-beside-send", keyboard: true)
        press(app.buttons["stop"])
        XCTAssertTrue(words(app, "Stopped by you").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].waitForNonExistence(timeout: 5))

        app = open("101", "stop", picture: "stopping")
        XCTAssertTrue(eventually { !app.buttons["stop"].isEnabled }, "The loader stands in it")
        _ = open("102", "lab-stopped", picture: "stopped-by-you")

        app = open("103", "resume-queue", picture: "stopped-and-messages-wait")
        press(app.buttons["resume-queue"])
        XCTAssertTrue(eventually { self.outgoing(app) == ["also update the gallery"] }, "Resume sends the first one")
        XCTAssertTrue(element(app, "queue-card").exists, "The second one waits for it")

        _ = open("104", "lab-stopped", picture: "stopped-elsewhere")

        app = open("105", "stop")
        press(app.buttons["stop"])
        says(app, "Already finished", picture: "105", "already-finished")

        app = open("106", "stop-card", picture: "not-sure-it-stopped")
        try audit(app)
        press(app.buttons["check-stop"])
        goes(app, "stop-card")
        XCTAssertTrue(words(app, "Stopped by you").waitForExistence(timeout: 5))

        app = open("107", "stop")
        press(app.buttons["stop"])
        says(app, "A newer turn runs", picture: "107", "newer-turn")
        XCTAssertTrue(app.buttons["stop"].exists, "Stop belongs to the new one")
    }

    // MARK: What went wrong

    @MainActor func testErrors() throws {
        for (frame, name) in [("116", "agent-stopped"), ("120", "model-not-available"), ("121", "chat-too-long"),
                              ("122", "answer-cut-off"), ("123", "workspace-asleep"), ("124", "workspace-silent"),
                              ("128", "work-was-lost")] {
            let app = open(frame, "trouble-act", picture: name)
            if frame == "116" { try audit(app) }
            press(app.buttons["trouble-act"])
            if frame == "120" { press(app.buttons["Opus 5.6"]) }
            goes(app, "trouble-card", within: 10)
        }

        var app = open("117", "trouble-act", picture: "usage-limit")
        press(app.buttons["trouble-act"])
        goes(app, "trouble-card")
        XCTAssertTrue(element(app, "queue-card").waitForExistence(timeout: 5), "It waits in the queue for its time")

        app = open("119", "trouble-card", picture: "signed-out")
        XCTAssertFalse(app.buttons["trouble-act"].exists, "Only the Mac can sign in")

        app = open("126", "trouble-act", picture: "tool-sign-in")
        press(app.buttons["trouble-act"])
        says(app, "https://linear.app/oauth/authorize")
        press(app.buttons["trouble-close"])
        goes(app, "trouble-card")

        app = open("127", "lab-pill", picture: "cloud-is-off")
        XCTAssertFalse(element(app, "lab-field").exists, "Nothing can be written")

        app = open("149", "stop")
        XCTAssertTrue(words(app, "Reconnecting the agent…").waitForExistence(timeout: 5))
        shoot(app, "149", "agent-reconnects")
    }

    // MARK: While you write

    @MainActor func testWriting() throws {
        var app = open("composer-82", "queue-card", picture: "small-queue", keyboard: true)
        press(app.buttons["lab-send"])
        XCTAssertTrue(eventually { app.buttons["queue-card"].label.contains("3 queued messages") },
                      "Your words wait behind the others")

        app = open("composer-84", "ask-approval-small", picture: "small-approval", keyboard: true)
        press(app.buttons["ask-answer"])
        XCTAssertTrue(element(app, "ask-approval").waitForExistence(timeout: 5), "Answer brings the whole card")
        XCTAssertEqual(element(app, "lab-field").value as? String, "and tell me what changed")

        app = open("composer-85", "status-line", picture: "one-line")
        press(app.buttons["status-line"])
        says(app, "Setting up the workspace…")

        app = open("composer-86", "ask-question-small", picture: "two-cards", keyboard: true)
        XCTAssertFalse(app.buttons["queue-card"].exists)
        try audit(app)

        app = open("composer-87", "ask-question-small", picture: "answer-with-a-picture", keyboard: true)
        press(app.buttons["lab-send"])
        goes(app, "ask-question-small")
        XCTAssertTrue(eventually { self.outgoing(app).count == 1 }, "The picture follows the answer")
    }

    // MARK: Steps

    /// Opens a frame's case and waits for what it is about. With `picture` it keeps the frame's picture under that name.
    @MainActor private func open(_ frame: String, _ identifier: String, picture: String? = nil, keyboard: Bool = false,
                                 line: UInt = #line) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-asks-lab", frame]
        app.launchForTest()
        XCTAssertTrue(element(app, identifier).waitForExistence(timeout: 10), "\(frame): no \(identifier)", line: line)
        if keyboard { XCTAssertTrue(eventually { app.showsKeyboard }, "\(frame): no keyboard", line: line) }
        if let picture { shoot(app, frame, picture) }
        return app
    }

    /// Keeps a picture once the screen has come to rest. The loaders never do, so only the bottom's own places count.
    @MainActor private func shoot(_ app: XCUIApplication, _ frame: String, _ name: String) {
        let field = element(app, "lab-field")
        var last = CGRect.null
        _ = eventually(3) {
            let now = field.exists ? field.frame : .zero
            defer { last = now }
            return now == last
        }
        keep(app, frame, name)
    }

    @MainActor private func keep(_ app: XCUIApplication, _ frame: String, _ name: String) {
        let picture = XCTAttachment(screenshot: app.screenshot())
        picture.name = (frame.hasPrefix("composer") ? "" : "session-") + frame + "-" + name
        picture.lifetime = .keepAlways
        add(picture)
    }

    /// The messages the chat draws before the agent has them.
    @MainActor private func outgoing(_ app: XCUIApplication) -> [String] {
        app.staticTexts.matching(identifier: "lab-outgoing").allElementsBoundByIndex.map(\.label)
    }

    /// The short notice at the top. It leaves by itself, so its picture is taken at once.
    @MainActor private func says(_ app: XCUIApplication, _ text: String, picture frame: String? = nil, _ name: String = "",
                                 line: UInt = #line) {
        let notice = app.staticTexts.matching(NSPredicate(format: "identifier == 'lab-notice' AND label == %@", text)).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 5), "It never said “\(text)”", line: line)
        if let frame { keep(app, frame, name) }
    }
}
