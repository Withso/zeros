import XCTest

/// Whole ways through a session of the example app, whose server takes messages, holds them and stops as the real one
/// does. How each card and row looks is tested on samples, in the other classes of the session.
final class SessionFlowTests: SessionAsksCase {
    private static let organization = "22222222-2222-4222-8222-222222222222"
    /// The workspace you may write in.
    private static let own = "33333333-aaaa-4333-8333-333333333333"
    /// The one you may only read.
    private static let readOnly = "44444444-4444-4444-8444-444444444444"
    private static let archived = "22222222-aaaa-4222-8222-222222222222"

    override func setUp() { continueAfterFailure = false }

    // MARK: Finding things

    @MainActor private func title(_ app: XCUIApplication) -> XCUIElement { app.buttons["session-title"].firstMatch }

    @MainActor private func message(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label CONTAINS %@", text)).firstMatch
    }

    private func link(_ workspace: String) throws -> URL {
        try XCTUnwrap(URL(string: "build.zeros.ios.alpha://workspace/\(Self.organization)/\(workspace)"))
    }

    /// Opens a workspace by its link, which leads to one of its chats, and from there the chat you name.
    @MainActor private func open(_ chat: String? = nil, in workspace: String = own, _ arguments: String...) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launch()
        app.open(try link(workspace))
        XCTAssertTrue(title(app).waitForExistence(timeout: 20), "The workspace’s chat didn’t open")
        if let chat { choose(chat, app) }
        return app
    }

    /// Chooses a chat in the title's menu.
    @MainActor private func choose(_ chat: String, _ app: XCUIApplication) {
        press(title(app))
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", chat)).firstMatch)
        XCTAssertTrue(app.buttons["All chats"].waitForNonExistence(timeout: 5), "The menu stayed open")
    }

    @MainActor private func say(_ text: String, _ app: XCUIApplication) {
        // On iOS 27 it says that it isn't in reach, and takes the tap.
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        type(text, into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
    }

    // MARK: Sending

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

    /// One message is on its way, the next one waits behind it, Stop holds what waits, and Resume lets it go.
    @MainActor func testMessagesGoOneAfterTheOther() throws {
        let app = try open("Planning session", in: Self.own, "-fixture-stop-cancelled")
        XCTAssertFalse(app.buttons["stop"].exists)
        say("Run the parity tests", app)
        XCTAssertTrue(message(app, "Run the parity tests").waitForExistence(timeout: 5), "It doesn’t stand in the chat")
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["queue-card"].exists, "Nothing holds it")

        say("Then open a PR", app)
        XCTAssertTrue(app.buttons["queue-card"].waitForExistence(timeout: 5), "The second one doesn’t wait")
        XCTAssertFalse(message(app, "Then open a PR").exists, "It stands in the chat before it is sent")

        press(app.buttons["stop"])
        XCTAssertTrue(words(app, "Stopped by you").waitForExistence(timeout: 5))
        press(app.buttons["resume-queue"])
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Then open a PR").waitForExistence(timeout: 5))
    }

    @MainActor func testSendNowJoinsTheRunningTurn() throws {
        let app = try open("Planning session")
        say("Run the parity tests", app)
        XCTAssertTrue(app.buttons["stop"].waitForExistence(timeout: 5))
        say("Also check the iOS build", app)
        press(app.buttons["queue-card"])
        hold(row(app, "Also check the iOS build"))
        press(app.buttons["Send now"])
        goes(app, "queue-card")
        XCTAssertTrue(message(app, "Also check the iOS build").waitForExistence(timeout: 5))
    }

    /// The server makes a chat with its first message.
    @MainActor func testANewChatStartsWithItsFirstMessage() throws {
        let app = try open("Planning session")
        press(title(app))
        press(app.buttons["New chat"])
        XCTAssertTrue(eventually { !((self.title(app).value as? String ?? "").contains("Planning session")) })
        say("Start the parity run", app)
        XCTAssertTrue(message(app, "Start the parity run").waitForExistence(timeout: 10))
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

    @MainActor func testStopWaitsForTheWorker() throws {
        let app = try stopRun("pending")
        XCTAssertTrue(words(app, "Stopping…").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["stop"].exists)
        let line = app.descendants(matching: .any)["session-live"].firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(line.label.contains("Stopping…"), line.label)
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

    @MainActor func testCheckAfterLostStop() throws {
        let app = try stopRun("lost")
        press(app.buttons["check-stop"])
        XCTAssertTrue(app.buttons["check-stop"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(words(app, "Stopping…").waitForExistence(timeout: 5))
    }

    // MARK: Answering

    @MainActor func testAPlanIsApproved() throws {
        let app = try open("Plan review")
        XCTAssertTrue(element(app, "ask-plan").waitForExistence(timeout: 10))
        press(app.buttons["plan-approve"])
        goes(app, "ask-plan", within: 10)
    }

    /// The agent waits for an approval and an answer, which come through the live connection.
    @MainActor func testAnApprovalAndAQuestionAreAnswered() throws {
        let app = try open("Needs you")
        let allow = app.buttons["ask-allow"], send = app.buttons["ask-send"]
        for _ in 1...2 {
            XCTAssertTrue(eventually(10) { allow.exists || send.exists }, "Nothing asks")
            let button = allow.exists ? allow : send
            press(button)
            XCTAssertTrue(button.waitForNonExistence(timeout: 10), "The card stays")
        }
        XCTAssertFalse(allow.exists || send.exists)
    }

    // MARK: Reading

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
