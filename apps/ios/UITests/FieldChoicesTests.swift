import XCTest

final class FieldChoicesTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func open(_ scenario: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-field-choices", scenario]
        app.launchForTest()
        let home = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"].firstMatch
        // On a cold launch Home can still be loading when the simulator starts answering queries.
        let loading = app.otherElements["Loading workspaces"].firstMatch
        if loading.exists { XCTAssertTrue(loading.waitForNonExistence(timeout: 45)) }
        XCTAssertTrue(home.waitForExistence(timeout: 15))
        press(home)
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15))
        return app
    }

    @MainActor private func limits(_ scenario: String) -> XCUIApplication {
        let app = open(scenario)
        press(app.buttons["More"].firstMatch)
        openDetailsMenu(app)
        press(app.buttons["Context and limits"].firstMatch)
        XCTAssertTrue(element(app, "context-chat").waitForExistence(timeout: 5))
        return app
    }

    @MainActor func testPlanWindowsBelongToTheCurrentAccount() {
        let app = limits("plan")
        XCTAssertTrue(words(app, "Your Claude plan").waitForExistence(timeout: 8))
        let short = words(app, "5 hours"), week = words(app, "This week")
        XCTAssertTrue(short.label.contains("38%") && short.label.contains("Starts again at"))
        XCTAssertTrue(week.label.contains("91%") && week.label.contains("Starts again on"))
        shoot(app, "composer-74-plan", settled: week)
    }

    @MainActor func testNoBalanceForAnAPIKeyOrSomeoneElsesPlan() {
        for scenario in ["key", "private"] {
            let app = limits(scenario)
            XCTAssertFalse(words(app, "Your Claude plan").exists)
            app.terminate()
        }
    }

    @MainActor private func field(_ scenario: String) -> XCUIApplication {
        let app = open(scenario)
        if !app.textViews["composer-text"].exists { press(app.buttons["composer-field"]) }
        XCTAssertTrue(app.textViews["composer-text"].waitForExistence(timeout: 5))
        return app
    }

    @MainActor private func chooseFast(_ app: XCUIApplication) {
        let model = app.buttons["model-menu"]
        XCTAssertTrue(eventually(10) { model.exists && model.value as? String == "Opus 5.5" })
        press(model)
        let speed = app.buttons["Fast"].firstMatch
        XCTAssertTrue(speed.waitForExistence(timeout: 5))
        shoot(app, "composer-65-model", settled: speed)
        press(speed)
        let fast = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Fast' AND label CONTAINS 'Uses more of your plan'")).firstMatch
        XCTAssertTrue(fast.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Normal"].firstMatch.isSelected)
        press(fast)
        XCTAssertTrue(eventually { model.value as? String == "Opus 5.5, Fast" })
        shoot(app, "composer-67-fast", settled: fast)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.2)).tap()
        XCTAssertTrue(fast.waitForNonExistence(timeout: 5))
    }

    @MainActor func testFastDisappearsOnAModelWithoutIt() {
        let app = field("fast")
        chooseFast(app)
        let model = app.buttons["model-menu"]
        press(model)
        press(app.buttons["Haiku 4.5"].firstMatch)
        XCTAssertTrue(eventually { model.value as? String == "Haiku 4.5" })
        press(model)
        XCTAssertTrue(app.buttons["Opus 5.5"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Fast"].firstMatch.exists)
    }

    @MainActor func testASideChatStartsAtNormal() {
        let app = field("side")
        chooseFast(app)
        let answer = words(app, "The notebook is ready.")
        hold(answer)
        press(app.buttons["Side chat from here"])
        XCTAssertTrue(answer.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.textViews["workspace-draft"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["close-new-chat"].isHittable)
        XCTAssertEqual(app.staticTexts["new-chat-title"].firstMatch.label, "New chat")
        let menus = app.buttons.matching(identifier: "model-menu")
        var front: XCUIElement?
        XCTAssertTrue(eventually(10) {
            let visible = menus.allElementsBoundByIndex.filter { $0.isHittable }
            guard visible.count == 1, let menu = visible.first else { return false }
            front = menu
            return menu.value as? String == "Opus 5.5"
        })
        guard let model = front else { return XCTFail("No unique tappable New chat model menu") }
        XCTAssertEqual(model.value as? String, "Opus 5.5")
        press(model)
        press(app.buttons["Fast"].firstMatch)
        let normal = app.buttons["Normal"].firstMatch
        XCTAssertTrue(normal.waitForExistence(timeout: 5))
        XCTAssertTrue(normal.isSelected)
    }

    @MainActor func testUnavailableSpeedLeavesTheMessageInTheQueue() {
        let app = field("refusal")
        chooseFast(app)
        type("Keep my choice", into: app.textViews["composer-text"])
        press(app.buttons["composer-send"])
        let card = app.buttons["queue-card"]
        XCTAssertTrue(eventually(10) {
            card.exists && card.label.contains("Fast isn’t available right now") && app.buttons["Try again"].firstMatch.exists
        })
        XCTAssertTrue(card.label.hasPrefix("Keep my choice"))
        XCTAssertFalse(card.label.contains("queued message"))
        shoot(app, "waiting-speed-refused", settled: card)
        press(card)
        hold(row(app, "Keep my choice"))
        press(app.buttons["Edit"].firstMatch)
        let model = app.buttons["model-menu"]
        XCTAssertTrue(eventually { model.exists && model.value as? String == "Opus 5.5, Fast" })
        press(model)
        press(app.buttons["Fast"].firstMatch)
        let normal = app.buttons["Normal"].firstMatch
        press(normal)
        XCTAssertTrue(eventually { normal.isSelected && model.value as? String == "Opus 5.5" })
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.2)).tap()
        XCTAssertTrue(normal.waitForNonExistence(timeout: 5))
        press(app.buttons["composer-send"])
        let sent = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'message-text' AND label CONTAINS 'Keep my choice'")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        XCTAssertFalse(card.exists)
    }

    @MainActor func testNoAgentStillOffersSetup() {
        let app = field("empty")
        let model = app.buttons["model-menu"]
        XCTAssertTrue(eventually(10) { model.exists && model.value as? String == "Agent" })
        press(model)
        let setup = words(app, "Set up agents in Zeros on your Mac.")
        XCTAssertTrue(setup.waitForExistence(timeout: 5))
        shoot(app, "composer-71-setup", settled: setup)
    }

    @MainActor func testNewChatCanRetryAndWaitsForAChoice() {
        let app = field("retry")
        let model = app.buttons["model-menu"]
        XCTAssertTrue(eventually(10) { model.exists && model.value as? String == "Agent" })
        type("My first message", into: app.textViews["composer-text"])
        let send = app.buttons["composer-send"]
        XCTAssertFalse(send.isEnabled)
        press(model)
        let failed = words(app, "Couldn’t load models")
        XCTAssertTrue(failed.waitForExistence(timeout: 5))
        shoot(app, "composer-72-retry", settled: failed)
        press(app.buttons["Try again"].firstMatch)
        let claude = words(app, "Claude Code")
        if !claude.waitForExistence(timeout: 2) { press(model) }
        XCTAssertFalse(send.isEnabled)
        press(claude)
        XCTAssertTrue(eventually { model.value as? String == "Opus 5.5" && send.isEnabled })
    }
}
