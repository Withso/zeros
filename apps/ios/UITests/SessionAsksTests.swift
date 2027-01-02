import XCTest

/// The cards above the message field on the real session screen, one sample for each. Every button's other ends, such as
/// an answer that comes late, are pressed in `SessionAsksLabTests`.
final class SessionAsksTests: SessionAsksCase {
    // MARK: Questions

    @MainActor func testQuestions() throws {
        var app = open("45", "ask-question", picture: "session-45-question")
        try audit(app, from: element(app, "ask-question"))
        press(option(app, "Agent mark"))
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        _ = open("46", "ask-question", picture: "session-46-several-answers")

        app = open("48", "ask-next")
        press(option(app, "Agent mark"))
        press(app.buttons["ask-next"])
        XCTAssertTrue(app.buttons["ask-back"].waitForExistence(timeout: 5))
        shoot(app, "session-48-several-questions", settled: option(app, "Show no mark at all"))
        press(option(app, "Show no mark at all"))
        press(app.buttons["ask-next"])
        press(option(app, "No, leave them"))
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("49", "ask-secret")
        let input = app.secureTextFields["ask-secret"].firstMatch
        XCTAssertEqual(input.placeholderValue, "Key or password")
        shoot(app, "secret-empty", settled: input)
        press(input)
        XCTAssertTrue(eventually { app.showsKeyboard })
        shoot(app, "secret-focused", settled: input)
        type(String(UUID().uuidString.prefix(6)), into: input)
        shoot(app, "session-49-secret", settled: element(app, "ask-secret"))
        XCTAssertTrue(app.buttons["ask-send"].isHittable, "The card stands above the keyboard")
        press(app.buttons["ask-send"])
        goes(app, "ask-question")

        app = open("50", "ask-menu", picture: "session-50-form")
        press(app.buttons["ask-decline"])
        goes(app, "ask-question")

        app = open("51", "ask-skip", picture: "session-51-skips-by-itself")
        press(app.buttons["ask-skip"])
        goes(app, "ask-question")
    }

    /// Composer 83 and 84: words in the field make the card small, and it comes back whole without them being lost.
    @MainActor func testSmallCards() throws {
        var app = open("composer-83", "ask-question-small", picture: "composer-83-small-question")
        press(element(app, "ask-question-small"))
        XCTAssertTrue(option(app, "Agent mark").waitForExistence(timeout: 5), "A tap brings the answers")

        app = open("composer-84", "ask-approval-small", picture: "composer-84-small-approval")
        try audit(app, from: element(app, "ask-approval-small"))
        press(app.buttons["ask-answer"])
        press(app.buttons["ask-allow"])
        goes(app, "ask-approval")
    }

    /// Composer 82 to 86 and Session 49 and 98 with the real message field and its keyboard.
    @MainActor func testWritingUnderACard() throws {
        var app = open("composer-83", "ask-question-small")
        write(app)
        shoot(app, "composer-83-small-question", settled: element(app, "ask-question-small"))
        press(app.buttons["composer-send"])
        goes(app, "ask-question-small")
        goes(app, "ask-question")
        XCTAssertFalse(app.buttons["queue-card"].exists, "The words were the answer and no message")

        app = open("composer-84", "ask-approval-small")
        write(app)
        shoot(app, "composer-84-small-approval", settled: element(app, "ask-approval-small"))
        press(app.buttons["ask-answer"])
        press(app.buttons["ask-allow"])
        goes(app, "ask-approval")
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["composer-field"].value as? String, "and tell me what changed", "Your words stay")

        app = open("composer-86", "ask-question")
        write(app)
        XCTAssertTrue(element(app, "ask-question-small").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["queue-card"].exists, "Only the question stands above the field")
        shoot(app, "composer-86-two-cards", settled: element(app, "ask-question-small"))
        try audit(app, from: element(app, "ask-question-small"))

        app = open("98", "queue-card")
        write(app)
        XCTAssertFalse(app.buttons["composer-send"].isEnabled, "A full queue takes no other message")
        shoot(app, "session-98-queue-is-full", settled: element(app, "queue-card"))

        app = open("91", "queue-card")
        press(app.buttons["queue-card"])
        hold(row(app, "then open a pull request"))
        press(app.buttons["Edit"])
        let text = app.textViews["composer-text"]
        XCTAssertTrue(eventually { text.exists && text.value as? String == "then open a pull request" })
        text.typeText(" as a draft")
        XCTAssertTrue(app.buttons["queue-card"].waitForNonExistence(timeout: 5), "Only the field shows the message you change")
        shoot(app, "session-93-change", settled: text)
        press(app.buttons["composer-send"])
        XCTAssertTrue(eventually { !text.exists || (text.value as? String ?? "").isEmpty }, "The field is free again")
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5), "All three wait again")
    }

    /// Puts the keyboard into the real message field, behind the words of the sample.
    @MainActor private func write(_ app: XCUIApplication, line: UInt = #line) {
        press(app.buttons["composer-field"], line: line)
        let text = app.textViews["composer-text"]
        XCTAssertTrue(text.waitForExistence(timeout: 5) && eventually { app.showsKeyboard }, "No keyboard", line: line)
    }

    // MARK: Approvals and plans

    @MainActor func testApprovals() throws {
        var app = open("52", "ask-approval", picture: "session-52-run-command")
        try audit(app, from: element(app, "ask-approval"))
        press(app.buttons["ask-allow"])
        goes(app, "ask-approval")

        app = open("53", "ask-more")
        press(app.buttons["ask-more"])
        XCTAssertTrue(app.buttons["Allow all commands in this chat"].waitForExistence(timeout: 5))
        let workspace = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Allow for this workspace'")).firstMatch
        XCTAssertTrue(workspace.waitForExistence(timeout: 5))
        shoot(app, "session-53-more-ways")

        _ = open("54", "ask-lines", picture: "session-54-apply-changes")
        _ = open("55", "ask-approval", picture: "session-55-connected-tool")
        _ = open("56", "ask-page", picture: "session-56-sign-in-page")
        _ = open("57", "ask-approval", picture: "session-57-write-outside")
        _ = open("66", "ask-mac-only", picture: "session-66-only-on-the-mac")

        app = open("62", "ask-approval", picture: "session-62-two-approvals")
        press(app.buttons["ask-allow"])
        XCTAssertTrue(words(app, "pnpm test:ios").waitForExistence(timeout: 5), "The second one comes to the front")
        press(app.buttons["ask-deny"])
        goes(app, "ask-approval")
    }

    @MainActor func testPlans() throws {
        var app = open("58", "ask-plan", picture: "session-58-plan")
        try audit(app, from: element(app, "ask-plan"))
        XCTAssertFalse(app.buttons["stop"].exists, "A plan that waits is ended by its answer")
        press(app.buttons["plan-approve"])
        goes(app, "ask-plan")

        app = open("59", "ask-plan")
        press(app.buttons["plan-open"])
        XCTAssertTrue(app.navigationBars["Plan"].waitForExistence(timeout: 5))
        shoot(app, "session-59-plan-page")
        press(app.shownButton("plan-reject"))
        XCTAssertTrue(app.navigationBars["Plan"].waitForNonExistence(timeout: 5))
        goes(app, "ask-plan")

        app = open("58", "ask-plan")
        press(app.buttons["plan-more"])
        press(app.buttons["Implement in new chat"])
        goes(app, "ask-plan")
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 5), "The new chat opens")
    }

    /// At the largest text sizes the buttons once stood right under the title, and the command out of sight between them.
    @MainActor func testACommandIsReadBeforeItsButtonsAtTheLargestText() {
        for sample in ["52", "53"] {
            let app = launch("asks-" + sample, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
            let card = element(app, "ask-approval"), command = element(app, "ask-detail")
            let deny = app.buttons["ask-deny"], allow = app.buttons["ask-allow"]
            XCTAssertTrue(card.waitForExistence(timeout: 10) && command.waitForExistence(timeout: 5))
            shoot(app, "session-\(sample)-approval-largest", settled: card)
            let end = min(card.frame.maxY - 14, deny.isHittable ? deny.frame.minY : .infinity)
            XCTAssertGreaterThan(end - command.frame.minY, 50, "\(sample): no line of the command is in sight")
            for _ in 0..<6 where !allow.isHittable { card.swipeUp(velocity: .slow) }
            XCTAssertTrue(allow.isHittable, "\(sample): the buttons can't be reached")
            XCTAssertGreaterThanOrEqual(deny.frame.minY, command.frame.maxY, "\(sample): a button stands over the command")
            XCTAssertGreaterThanOrEqual(card.frame.minY, app.navigationBars.firstMatch.frame.maxY, "\(sample): the card runs under the title")
            shoot(app, "session-\(sample)-approval-largest-buttons", settled: allow)
            press(allow)
            goes(app, "ask-approval")
        }
    }

    /// Two commands wait: the second card has to open at its command too, not where the first was left.
    @MainActor func testTheSecondCommandIsReadBeforeItsButtonsAtTheLargestText() {
        let app = launch("asks-62-long", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let card = element(app, "ask-approval"), command = element(app, "ask-detail"), allow = app.buttons["ask-allow"]
        XCTAssertTrue(card.waitForExistence(timeout: 10) && command.waitForExistence(timeout: 5))
        shoot(app, "session-62-largest-first", settled: card)
        let first = command.label
        for _ in 0..<6 where !allow.isHittable { card.swipeUp(velocity: .slow) }
        shoot(app, "session-62-largest-first-end", settled: allow)
        press(allow)
        let next = NSPredicate(format: "label != %@", first)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: next, evaluatedWith: command)], timeout: 10), .completed)
        sleep(1)
        shoot(app, "session-62-largest-second", settled: card)
        XCTAssertFalse(allow.isHittable, "The second card opens with Allow once under the finger")
        XCTAssertGreaterThanOrEqual(command.frame.minY, card.frame.minY, "The second command begins above the card's edge")
    }

    /// The next command stands where the last one stood, so a second tap would allow what nobody has read.
    @MainActor func testADoubleTapAllowsOneCommand() {
        let app = launch("asks-62"), allow = app.buttons["ask-allow"]
        let first = words(app, "In zeros. It merges"), second = words(app, "In zeros")
        XCTAssertTrue(first.waitForExistence(timeout: 10) && eventually { allow.isHittable })
        waitUntilStill(allow)
        allow.doubleTap()
        XCTAssertTrue(first.waitForNonExistence(timeout: 5), "The first command is still asked")
        sleep(1)
        shoot(app, "session-62-after-a-double-tap")
        XCTAssertTrue(second.exists && element(app, "ask-detail").exists, "The second command was allowed too")
        press(allow)
        goes(app, "ask-approval")
    }

    /// The lines of a changed file scroll with the card as a command does, not in a box of their own that hides most of them.
    @MainActor func testAChangeIsReadBeforeItsButtonsAtTheLargestText() {
        let app = launch("asks-54", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let card = element(app, "ask-approval"), lines = element(app, "ask-lines"), allow = app.buttons["ask-allow"]
        XCTAssertTrue(card.waitForExistence(timeout: 10) && lines.waitForExistence(timeout: 5))
        shoot(app, "session-54-largest", settled: card)
        XCTAssertFalse(allow.isHittable, "The card opens with Allow once under the finger")
        // Before the first swipe: a box of its own would show the last line too once it is scrolled.
        let last = lines.descendants(matching: .any)["Added: .animation(nil, value: on)"]
        XCTAssertTrue(last.exists && last.frame.maxY <= lines.frame.maxY + 1, "The last line is hidden in a box of its own")
        card.swipeUp(velocity: .slow)
        shoot(app, "session-54-largest-lines", settled: card)
        for _ in 0..<12 where !allow.isHittable { card.swipeUp(velocity: .slow) }
        XCTAssertTrue(allow.isHittable, "The buttons can't be reached")
        XCTAssertGreaterThanOrEqual(app.buttons["ask-deny"].frame.minY, lines.frame.maxY, "A button stands over the lines")
        shoot(app, "session-54-largest-buttons", settled: allow)
        press(allow)
        goes(app, "ask-approval")
    }

    /// On an iPhone on its side a card once ran under the title, which then stood on the card's first words.
    @MainActor func testCardsEndUnderTheTitleOnTheirSide() {
        addTeardownBlock { @MainActor in XCUIDevice.shared.orientation = .portrait }
        for (sample, name) in [("45", "ask-question"), ("48", "ask-question"), ("54", "ask-approval"), ("58", "ask-plan")] {
            let app = launchOnItsSide(sample), card = element(app, name)
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            waitUntilStill(card)
            shootOnItsSide("session-\(sample)-on-its-side")
            let title = app.navigationBars.firstMatch.frame.maxY, field = element(app, "composer").frame
            XCTAssertGreaterThanOrEqual(card.frame.minY, title, "\(sample): the card runs under the title")
            XCTAssertLessThanOrEqual(card.frame.maxY, field.minY, "\(sample): the card runs into the field")
            XCTAssertGreaterThan(card.frame.height, 150, "\(sample): the card is folded without need")
        }
        let app = launchOnItsSide("54"), allow = app.buttons["ask-allow"]
        press(allow)
        goes(app, "ask-approval")
    }

    /// With the keyboard there is room for the field only. The card once lay over the title.
    @MainActor func testTheFieldStandsAloneOverTheKeyboardOnItsSide() {
        addTeardownBlock { @MainActor in XCUIDevice.shared.orientation = .portrait }
        let app = launchOnItsSide("52"), card = element(app, "ask-approval"), small = element(app, "ask-approval-small")
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        write(app)
        let text = app.textViews["composer-text"]
        waitUntilStill(text)
        shootOnItsSide("session-52-on-its-side-writing")
        let title = app.navigationBars.firstMatch.frame.maxY
        XCTAssertFalse(card.exists, "The whole card stays over the keyboard")
        XCTAssertTrue(!small.exists || small.frame.minY >= title, "The card lies over the title")
        XCTAssertGreaterThanOrEqual(text.frame.minY, title, "The field runs under the title")
        text.typeText("and tell me")
        XCTAssertEqual(text.value as? String, "and tell me")
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(small.waitForExistence(timeout: 5), "Upright the small card is back")
        shoot(app, "session-52-upright-again", settled: small)
        press(app.buttons["ask-answer"])
        XCTAssertTrue(card.waitForExistence(timeout: 5))
    }

    @MainActor private func launchOnItsSide(_ sample: String) -> XCUIApplication {
        let app = launch("asks-" + sample)
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(eventually { app.frame.width > app.frame.height })
        return app
    }

    @MainActor private func shootOnItsSide(_ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        // The app's own picture is cut while it lies on its side.
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "tour-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    // MARK: Messages that wait

    @MainActor func testWaitingReasons() {
        for (sample, name) in [("89", "offline"), ("90", "one-waits"), ("98", "queue-is-full"), ("99", "zeros-is-updated"),
                               ("125", "workspace-did-not-start"), ("148", "creator-has-to-connect")] {
            let app = open(sample, "queue-card", picture: "session-\(sample)-\(name)")
            if name == "creator-has-to-connect" {
                checkCreatorRefusal(app, large: false)
                app.terminate()
                let large = launch("asks-" + sample, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
                checkCreatorRefusal(large, large: true)
            }
        }
    }

    @MainActor private func checkCreatorRefusal(_ app: XCUIApplication, large: Bool) {
        let card = app.buttons["queue-card"], choice = app.buttons["choose-agent"]
        let reason = "The creator has to connect Claude Code"
        XCTAssertTrue(eventually(10) { card.exists && card.label.contains(reason) && choice.isHittable })
        XCTAssertEqual(app.buttons.matching(identifier: "choose-agent").count, 1)
        XCTAssertEqual(choice.label, "Choose an agent")
        if large {
            XCTAssertLessThanOrEqual(card.frame.maxY, choice.frame.minY)
            shoot(app, "waiting-creator-largest", settled: card)
        } else {
            // A single line of message and one of reason occupy 66 points. Only the reason wraps.
            XCTAssertGreaterThan(card.frame.height, 74)
            XCTAssertLessThan(card.frame.height, 92)
            XCTAssertLessThanOrEqual(card.frame.maxX, choice.frame.minX)
        }
        press(card)
        XCTAssertTrue(eventually { card.value as? String == "Expanded" && card.label.contains(reason) })
        XCTAssertTrue(choice.isHittable)
        shoot(app, large ? "waiting-creator-open-largest" : "waiting-creator-open", settled: card)
    }

    @MainActor func testQueue() throws {
        let second = "then open a pull request", third = "and write one line for the release notes"
        var app = open("91", "queue-card")
        press(app.buttons["queue-card"])
        XCTAssertTrue(row(app, third).waitForExistence(timeout: 5))
        shoot(app, "session-91-queue-open")
        try audit(app, from: element(app, "queue-card"))
        row(app, third).swipeLeft()
        press(app.buttons["Delete"])
        XCTAssertTrue(row(app, third).waitForNonExistence(timeout: 5))
        hold(row(app, second))
        XCTAssertTrue(app.buttons["Send now"].waitForExistence(timeout: 5))
        shoot(app, "session-92-queue-menu")

        app = open("96", "retry-send", picture: "session-96-not-sent")
        let refused = app.buttons["queue-card"]
        XCTAssertTrue(refused.label.contains("Couldn’t be sent"))
        XCTAssertFalse(refused.label.contains("queued message"))
        XCTAssertEqual(app.buttons["retry-send"].label, "Try again")
        XCTAssertTrue(refused.frame.maxX <= app.buttons["retry-send"].frame.minX)
        press(app.buttons["retry-send"])
        goes(app, "queue-card")

        app = open("97", "choose-agent", picture: "session-97-choose-an-agent")
        press(app.buttons["choose-agent"])
        press(app.buttons["Codex"])
        press(app.buttons["GPT-5.5"])
        goes(app, "queue-card")

        app = open("composer-86", "ask-question", picture: "composer-86-two-cards")
        XCTAssertFalse(app.buttons["queue-card"].exists, "Only the question stands above the field")
    }

    // MARK: What went wrong

    /// At the largest text size its words once stood above and below the button.
    @MainActor func testTheButtonOfACardHoldsTheLargestWords() {
        let app = launch("asks-116", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let again = app.buttons["trouble-act"]
        XCTAssertTrue(again.waitForExistence(timeout: 10))
        shoot(app, "session-116-largest-text", settled: again)
        XCTAssertGreaterThan(again.frame.height, 60)
        XCTAssertTrue(again.isHittable)
    }

    @MainActor func testErrors() throws {
        for (sample, name) in [("116", "agent-stopped"), ("122", "answer-cut-off"), ("128", "work-was-lost")] {
            let app = open(sample, "trouble-act", picture: "session-\(sample)-\(name)")
            if sample == "116" { try audit(app, from: element(app, "trouble-card")) }
            press(app.buttons["trouble-act"])
            goes(app, "trouble-card", within: 10)
        }
        _ = open("121", "trouble-act", picture: "session-121-chat-too-long")

        var app = open("117", "trouble-act", picture: "session-117-usage-limit")
        press(app.buttons["trouble-act"])
        goes(app, "trouble-card")
        XCTAssertTrue(element(app, "queue-card").waitForExistence(timeout: 5), "It waits in the queue for its time")

        app = open("119", "trouble-card", picture: "session-119-signed-out")
        XCTAssertFalse(app.buttons["trouble-act"].exists, "Only the Mac can sign in")

        app = open("120", "trouble-act", picture: "session-120-model-not-available")
        press(app.buttons["trouble-act"])
        XCTAssertTrue(app.buttons["Sonnet 5.5"].waitForExistence(timeout: 5))
        shoot(app, "session-120-models")
        XCTAssertFalse(app.buttons["Opus 5.5"].exists, "The one that can't run isn't offered")
        press(app.buttons["Sonnet 5.5"])
        goes(app, "trouble-card")

        app = open("126", "trouble-act", picture: "session-126-tool-sign-in")
        press(app.buttons["trouble-close"])
        goes(app, "trouble-card")
    }

    /// The longest text of all sheets: no line of it stays readable beside the title it passes.
    @MainActor func testALongPlanEndsUnderItsTitle() throws {
        let app = launch("asks-59", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXXXL"])
        press(app.buttons["plan-open"])
        let bar = app.navigationBars["Plan"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        try checkEndsUnderTitle(app, in: app, after: bar.buttons["Close"].firstMatch, pulling: -35, picture: "session-59-under-the-title")
    }

    /// Opens a sample and waits for its card. With `picture` it keeps the frame's picture under that name.
    @MainActor private func open(_ sample: String, _ identifier: String, picture: String? = nil,
                                 line: UInt = #line) -> XCUIApplication {
        let app = launch("asks-" + sample), card = element(app, identifier)
        XCTAssertTrue(card.waitForExistence(timeout: 10), "\(sample): no \(identifier)", line: line)
        if let picture { shoot(app, picture, settled: card) }
        return app
    }
}
