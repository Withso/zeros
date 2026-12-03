import XCTest

final class LaunchTests: XCTestCase {
    @MainActor
    func testFixtureNavigationReturnsToInvokingWorkspace() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Zeros Alpha"].waitForExistence(timeout: 10))
        let workspace = app.buttons["Example workspace"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        try app.performAccessibilityAudit()
        let home = XCTAttachment(screenshot: app.screenshot())
        home.name = "Workspaces with fixture data"
        home.lifetime = .keepAlways
        add(home)
        workspace.tap()
        app.buttons["Planning session"].tap()
        XCTAssertTrue(app.navigationBars["Planning session"].exists)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["Workspace status"].tap()
        let repository = app.descendants(matching: .any)["status-repository"].firstMatch
        XCTAssertTrue(repository.waitForExistence(timeout: 5))
        XCTAssertTrue([repository.label, repository.value as? String ?? ""].joined().contains("example/project"))
        app.buttons["Done"].tap()
        XCTAssertTrue(app.navigationBars["Example workspace"].exists)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["New Workspace"].tap()
        XCTAssertTrue(app.navigationBars["New Workspace"].exists)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(workspace.exists)
        app.buttons["Organization"].tap()
        app.buttons["Empty organization"].tap()
        XCTAssertTrue(app.staticTexts["No workspaces"].waitForExistence(timeout: 5))
        XCTAssertFalse(workspace.exists)
    }
}
