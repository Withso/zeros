import XCTest

/// Walks the fixture app's screens and keeps a screenshot of each, named for the design board it should match.
/// CI uploads them, so a change can be compared with the boards without a device.
final class ScreenTourTests: XCTestCase {
    @MainActor private func launch(_ arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launch()
        return app
    }

    @MainActor private func shoot(_ app: XCUIApplication, _ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "tour-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor func testHomeAndSettings() {
        let app = launch()
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 10))
        shoot(app, "home-01-home")
        app.buttons["Organization"].tap()
        shoot(app, "home-02-organization-menu")
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        shoot(app, "settings-01-settings")
        app.buttons["Support"].tap()
        XCTAssertTrue(app.navigationBars["Support"].waitForExistence(timeout: 5))
        shoot(app, "settings-02-support")
        app.navigationBars["Support"].buttons.element(boundBy: 0).tap()
        app.swipeDown(velocity: .fast)
        XCTAssertTrue(app.buttons["list-all"].waitForExistence(timeout: 5))
        app.buttons["View options"].tap()
        shoot(app, "home-03-view-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)).tap()
        app.buttons["list-all"].tap()
        XCTAssertTrue(app.buttons["workspace-44444444-4444-4444-8444-444444444444"].waitForExistence(timeout: 10))
        shoot(app, "home-04-all-agents")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let repository = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "repository-")).firstMatch
        if repository.waitForExistence(timeout: 5) {
            repository.tap()
            shoot(app, "home-05-repository")
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        app.buttons["New Workspace"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace-draft"].firstMatch.waitForExistence(timeout: 5))
        shoot(app, "new-01-new-workspace")
    }

    @MainActor func testSession() {
        let app = launch()
        let all = app.buttons["list-all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        workspace.tap()
        XCTAssertTrue(app.buttons["Planning session"].waitForExistence(timeout: 10))
        shoot(app, "session-01-workspace")
        app.buttons["List every MCP server and where it is declared"].tap()
        let run = app.buttons.containing(NSPredicate(format: "label BEGINSWITH %@", "Explored")).firstMatch
        XCTAssertTrue(run.waitForExistence(timeout: 20))
        shoot(app, "chat-01-answer")
        let timeline = app.scrollViews["transcript-timeline"]
        for _ in 0..<4 where !run.isHittable { timeline.swipeDown() }
        shoot(app, "chat-02-top")
        run.tap()
        shoot(app, "chat-03-steps-opened")
        let lint = app.buttons["tool-run-8"]
        if lint.waitForExistence(timeout: 5) {
            lint.tap()
            shoot(app, "chat-04-failed-step")
        }
        timeline.swipeUp()
        shoot(app, "chat-05-scrolled")
        app.buttons["session-switcher"].tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))
        shoot(app, "chat-06-sessions-sheet")
        app.buttons["session-choice-chat-1"].tap()
        XCTAssertTrue(app.buttons["Workspace menu"].waitForExistence(timeout: 10))
        shoot(app, "chat-07-planning")
        app.buttons["Workspace menu"].tap()
        shoot(app, "chat-08-workspace-menu")
    }

    @MainActor func testComposer() throws {
        let app = launch(["-fixture-attachments"])
        app.open(try XCTUnwrap(URL(string:
            "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/33333333-aaaa-4333-8333-333333333333")))
        let planning = app.buttons["Planning session"]
        XCTAssertTrue(planning.waitForExistence(timeout: 10))
        planning.tap()
        let composer = app.descendants(matching: .any)["composer"].firstMatch
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        shoot(app, "send-01-composer")
        composer.tap()
        composer.typeText("Match this layout")
        shoot(app, "send-02-typing")
        let chip = app.buttons["agent-chip"]
        if chip.waitForExistence(timeout: 5) {
            chip.tap()
            shoot(app, "send-03-agent-sheet")
        }
    }
}
