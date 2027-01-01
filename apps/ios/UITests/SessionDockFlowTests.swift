import XCTest

final class SessionDockFlowTests: SessionLaunchCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func checkPair(_ app: XCUIApplication, _ first: XCUIElement, _ last: XCUIElement,
                                      large: Bool = false, scrolled: Bool = false) {
        let arrow = app.buttons["jump-latest"]
        XCTAssertTrue(eventually { first.isShown && last.isShown && arrow.exists == scrolled })
        waitUntilStill(last)
        for button in [first, last] + (scrolled ? [arrow] : []) {
            XCTAssertTrue(button.isHittable && button.isEnabled)
            XCTAssertGreaterThanOrEqual(button.frame.width, 44)
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
            XCTAssertEqual(button.frame.midY, last.frame.midY, accuracy: 1)
            XCTAssertGreaterThanOrEqual(button.frame.minX, 0)
            XCTAssertLessThanOrEqual(button.frame.maxX, app.frame.maxX)
            if !large { XCTAssertEqual(button.frame.height, 44, accuracy: 1) }
        }
        XCTAssertEqual(last.frame.minX - first.frame.maxX, 8, accuracy: 1)
        let middle = (first.frame.minX + last.frame.maxX) / 2
        if scrolled {
            XCTAssertGreaterThanOrEqual(arrow.frame.minX - last.frame.maxX, 7)
            XCTAssertLessThanOrEqual(middle, app.frame.midX + 1)
        } else {
            XCTAssertEqual(middle, app.frame.midX, accuracy: 1)
        }
        if !large {
            // Two points of the tap target extend below the glass.
            XCTAssertEqual(element(app, "composer").frame.minY - last.frame.maxY, 10, accuracy: 1)
        }
    }

    @MainActor func testTwoAgentsBesideChangedFiles() throws {
        try checkAgents(review: false, large: false)
        try checkAgents(review: false, large: true)
    }

    @MainActor func testTwoAgentsBesideAReviewWhileReading() throws {
        try checkAgents(review: true, large: false)
        try checkAgents(review: true, large: true)
    }

    @MainActor private func checkAgents(review: Bool, large: Bool) throws {
        let size = large ? "UICTContentSizeCategoryAccessibilityXXXL" : "UICTContentSizeCategoryL"
        let app = try open("Planning session", in: Self.own, "-fixture-dock-agents",
                           review ? "-fixture-pull" : "-fixture-change-count", review ? "review" : "-fixture-dock-lines",
                           "-UIPreferredContentSizeCategoryName", size)
        defer { app.terminate() }
        let agents = app.buttons["background-head"], status = app.buttons["session-pull-request"]
        let name = (review ? "dock-agents-review" : "dock-agents-files") + (large ? "-largest" : "")
        let value = review ? "180 lines added, 3 lines removed" : "149 lines added, 105 lines removed"
        XCTAssertTrue(eventually(15) { status.exists && status.value as? String == value })
        XCTAssertTrue(eventually { agents.exists && agents.label == "2 background agents" })
        XCTAssertFalse(app.buttons["stop"].exists)
        checkPair(app, agents, status, large: large)
        if review {
            XCTAssertTrue(status.label.hasPrefix("Waiting for review") && status.label.contains("12"))
        } else {
            XCTAssertEqual(status.label, "4 changed files")
        }
        if !large {
            XCTAssertGreaterThan(agents.frame.width, 100)
            if review {
                XCTAssertGreaterThan(status.frame.width, 181)
                XCTAssertLessThan(status.frame.width, 230, "The review must drop both totals")
            } else {
                XCTAssertGreaterThan(status.frame.width, 145, "Both counts fit beside the file count")
            }
        }
        let first = agents.frame, second = status.frame
        XCTAssertEqual(first.height, second.height, accuracy: 1)
        shoot(app, name, settled: status)
        app.swipeDown()
        let jump = app.buttons["jump-latest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        waitUntilStill(jump)
        XCTAssertTrue(agents.isShown && agents.isEnabled && jump.isShown && jump.isEnabled)
        XCTAssertEqual(agents.label, "2 background agents")
        XCTAssertEqual(agents.frame.height, first.height, accuracy: 1)
        XCTAssertEqual(agents.frame.width, first.width, accuracy: 1)
        XCTAssertEqual(agents.frame.midY, jump.frame.midY, accuracy: 1)
        XCTAssertGreaterThanOrEqual(jump.frame.width, 44)
        XCTAssertGreaterThanOrEqual(jump.frame.height, 44)
        XCTAssertGreaterThanOrEqual(jump.frame.minX - agents.frame.maxX, 7)
        // At the largest size the files pill already has no totals to give up.
        if large && !review && first.width + 8 + second.width + 8 > jump.frame.minX - 14 {
            XCTAssertTrue(status.waitForNonExistence(timeout: 5))
        } else {
            checkPair(app, agents, status, large: large, scrolled: true)
            XCTAssertEqual(status.frame.height, second.height, accuracy: 1)
            XCTAssertEqual(status.value as? String, value)
            if review { XCTAssertEqual(status.label, "Waiting for review, number 12") }
            if !large { XCTAssertGreaterThan(agents.frame.width, 100) }
        }
        shoot(app, name + "-scrolled", settled: jump)
        press(jump)
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
        checkPair(app, agents, status, large: large)
        XCTAssertEqual(status.value as? String, value)
        XCTAssertEqual(status.frame.width, second.width, accuracy: 1)
        XCTAssertEqual(agents.frame.height, first.height, accuracy: 1)
        press(agents)
        let notes = app.buttons["background-notes"], tests = app.buttons["background-examples"]
        XCTAssertTrue(notes.waitForExistence(timeout: 5))
        XCTAssertTrue(tests.exists && !status.exists)
        XCTAssertEqual(agents.value as? String, "Expanded")
        if !review && !large {
            XCTAssertEqual(notes.label, "Notebook")
            XCTAssertEqual(tests.label, "Examples")
            shoot(app, "dock-agents-open", settled: tests)
        }
        press(agents)
        XCTAssertTrue(notes.waitForNonExistence(timeout: 5))
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.value as? String, value)
        if review { XCTAssertEqual(status.label, "Waiting for review, number 12") }
        if !review && !large {
            press(agents)
            press(notes)
            XCTAssertTrue(element(app, "helper-task").waitForExistence(timeout: 5))
        }
    }

    @MainActor func testWakeBesideADraftWhileAsleep() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-asleep", "-fixture-wake-button", "-fixture-pull", "draft")
        let wake = app.buttons["session-wake"], status = app.buttons["session-pull-request"]
        XCTAssertTrue(eventually(15) { status.exists && status.label.contains("12") && status.label.hasPrefix("Draft") })
        XCTAssertTrue(wake.waitForExistence(timeout: 5))
        XCTAssertEqual(wake.label, "Wake workspace")
        XCTAssertTrue(eventually { status.value as? String == "149 lines added, 105 lines removed" })
        checkPair(app, wake, status)
        XCTAssertGreaterThan(wake.frame.width, 135, "Wake workspace fits beside the draft")
        shoot(app, "dock-wake-draft", settled: status)
        press(status)
        XCTAssertTrue(app.navigationBars["Workspace status"].waitForExistence(timeout: 5))
        XCTAssertTrue(element(app, "pull-request-state").waitForExistence(timeout: 10))
        captureStatusPair(app, "sleeping-draft")
        checkStatusTotals(app, files: "4", lines: "149 lines added, 105 lines removed")
        press(app.buttons["Close"].firstMatch)
        XCTAssertTrue(wake.waitForExistence(timeout: 5))
        XCTAssertTrue((title(app).value as? String)?.contains("Asleep") == true)
    }

    @MainActor func testAQuestionTakesThePlaceOfTwoAgentsAndThreeMessages() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-dock-agents", "-fixture-change-count",
                           "-fixture-dock-lines", "-fixture-stop-cancelled", "-fixture-dock-question")
        let agents = app.buttons["background-head"], files = app.buttons["session-pull-request"], queue = app.buttons["queue-card"]
        XCTAssertTrue(eventually(15) { files.exists && files.label == "4 changed files" && agents.exists })
        let request = "Run the notebook tests"
        say(request, app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        let messages = ["Update the examples", "Check the links", "Write a short summary"]
        say(messages[0], app)
        XCTAssertTrue(eventually { queue.exists && queue.label == "1 queued message" })
        if app.buttons["composer-field"].exists { press(app.buttons["composer-field"]) }
        type(messages[1], into: app.textViews["composer-text"])
        XCTAssertTrue(eventually { app.showsKeyboard && !agents.exists && !files.exists && queue.isShown })
        shoot(app, "dock-writing-next", settled: queue)
        press(app.buttons["composer-send"])
        XCTAssertTrue(eventually { queue.label == "2 queued messages" })
        say(messages[2], app)
        XCTAssertTrue(eventually { queue.label == "3 queued messages" })
        closeDockKeyboard(app)
        // Dismissing the keyboard can also scroll back through the answer.
        let jump = app.buttons["jump-latest"]
        if jump.waitForExistence(timeout: 1) { press(jump) }
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
        let latest = message(app, request)
        XCTAssertTrue(eventually { latest.isShown })
        checkPair(app, agents, queue)
        XCTAssertLessThanOrEqual(latest.frame.maxY, queue.frame.minY)
        XCTAssertEqual(agents.label, "2 background agents")
        XCTAssertFalse(files.exists)
        shoot(app, "dock-agents-queued", settled: agents)
        press(queue)
        for text in messages { XCTAssertTrue(row(app, text).waitForExistence(timeout: 5)) }
        XCTAssertEqual(queue.value as? String, "Expanded")
        XCTAssertFalse(agents.exists || files.exists)
        shoot(app, "dock-queue-open", settled: row(app, messages[2]))
        press(queue)
        XCTAssertTrue(agents.waitForExistence(timeout: 5))
        press(app.buttons["opening-event"])
        let send = app.buttons["ask-send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        XCTAssertTrue(words(app, "Which runner should the parity tests use?").exists)
        XCTAssertFalse(agents.exists || files.exists || queue.exists)
        XCTAssertTrue(send.isHittable && send.isEnabled)
        shoot(app, "dock-question-alone", settled: send)
        press(send)
        goes(app, "ask-question")
        XCTAssertTrue(eventually { queue.exists && queue.label == "3 queued messages" && agents.exists })
        press(queue)
        for text in messages { XCTAssertTrue(row(app, text).waitForExistence(timeout: 5)) }
    }

    @MainActor func testStoppingWithOneFoldedMessageKeepsACompactPreview() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled")
        say("Run the checks", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 10))
        let text = "Update the examples"
        say(text, app)
        let card = app.buttons["queue-card"], resume = app.buttons["resume-queue"]
        XCTAssertTrue(eventually { card.exists && card.label == "1 queued message" })
        closeDockKeyboard(app)
        press(app.buttons["stop"])
        XCTAssertTrue(resume.waitForExistence(timeout: 10))
        waitUntilStill(card)
        XCTAssertEqual(card.label, text + ", Paused after Stop")
        XCTAssertEqual(card.value as? String, "Collapsed")
        XCTAssertFalse(row(app, text).exists || app.buttons["waiting-messages"].exists)
        XCTAssertTrue(resume.isHittable && resume.isEnabled)
        XCTAssertLessThanOrEqual(card.frame.maxX, resume.frame.minX)
        XCTAssertGreaterThanOrEqual(card.frame.height, 60)
        XCTAssertLessThan(card.frame.height, 80)
        shoot(app, "dock-paused-compact", settled: card)
        press(resume)
        goes(app, "queue-card")
        XCTAssertTrue(message(app, text).waitForExistence(timeout: 10))
    }

    @MainActor func testTheLastLineFollowsAStreamingAnswerAsFilesReturn() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-change-count", "-fixture-dock-lines", "-fixture-dock-stream")
        let files = app.buttons["session-pull-request"], stop = app.buttons["stop"], advance = app.buttons["opening-event"]
        let field = element(app, "composer"), jump = app.buttons["jump-latest"]
        XCTAssertTrue(eventually(15) { files.exists && files.value as? String == "149 lines added, 105 lines removed" })
        waitUntilStill(field)
        let initial = field.frame
        func capture(_ name: String, _ line: XCUIElement, working: Bool) {
            let boundary = working ? field : files
            XCTAssertTrue(eventually(10) {
                line.exists && boundary.exists && files.exists != working && stop.exists == working && !jump.exists
                    && line.frame.maxY <= boundary.frame.minY && line.frame.maxY > app.frame.midY
            }, name)
            waitUntilStill(line)
            let y = line.frame.maxY
            XCTAssertEqual(field.frame, initial)
            XCTAssertFalse(app.showsKeyboard || jump.exists)
            XCTAssertTrue(line.isHittable)
            shoot(app, "dock-stream-" + name, settled: line)
            XCTAssertEqual(line.frame.maxY, y, accuracy: 1)
            XCTAssertLessThanOrEqual(line.frame.maxY, boundary.frame.minY)
        }
        capture("before", words(app, "The notebook checks passed."), working: false)
        press(advance)
        capture("working", message(app, "How do I verify the summary?"), working: true)
        press(advance)
        capture("first", words(app, "The title should stay visible."), working: true)
        press(advance)
        let last = words(app, "The original notes should still be there.")
        capture("long", last, working: true)
        let gap = field.frame.minY - last.frame.maxY
        press(advance)
        capture("finished", last, working: false)
        XCTAssertEqual(files.value as? String, "149 lines added, 105 lines removed")
        XCTAssertEqual(files.frame.minY - last.frame.maxY, gap, accuracy: 24)
    }
}
