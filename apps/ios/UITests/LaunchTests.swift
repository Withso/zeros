import XCTest

final class LaunchTests: XCTestCase {
    @MainActor private func fixtureApp() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        return app
    }

    @MainActor
    func testPersonalExplainsTheSnapshotLimitWithoutOfferingAnotherPage() {
        let app = fixtureApp()
        app.launch()
        app.buttons["Organization"].tap()
        app.buttons["Personal"].tap()
        XCTAssertTrue(app.staticTexts["From the latest 200 workspaces, including archived."].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["workspace-50000000-0000-4000-8000-000000000001"].exists)
        XCTAssertFalse(app.buttons["Load more"].exists)
    }

    @MainActor
    func testLoadedRowsSortAndFilterWithoutChangingPageIdentity() {
        let app = fixtureApp()
        app.launch()
        let earlier = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        let revisited = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        app.buttons["Load more"].tap()
        XCTAssertTrue(revisited.waitForExistence(timeout: 5))
        XCTAssertLessThan(revisited.frame.midY, earlier.frame.midY)
        app.buttons["Sort and filter"].tap()
        app.buttons["Date created"].tap()
        XCTAssertLessThan(earlier.frame.midY, revisited.frame.midY)
        app.buttons["Sort and filter"].tap()
        app.buttons["Archived"].tap()
        XCTAssertTrue(app.buttons["workspace-22222222-aaaa-4222-8222-222222222222"].waitForExistence(timeout: 5))
        XCTAssertFalse(earlier.exists)
    }

    @MainActor
    func testNewWorkspaceKeepsDraftAndRepositorySelection() throws {
        let app = fixtureApp()
        app.launch()
        app.buttons["New Workspace"].tap()
        let entry = app.descendants(matching: .any)["workspace-draft"].firstMatch
        entry.tap()
        entry.typeText("Plan the next change")
        app.buttons["repository-chip"].tap()
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("notes")
        let notes = app.buttons["repo-example/notes"]
        XCTAssertFalse(app.buttons["repo-example/project"].exists)
        notes.tap()
        XCTAssertTrue(app.buttons["repository-chip"].label.contains("example/notes"))
        XCTAssertTrue((entry.value as? String)?.contains("Plan the next change") == true)
        XCTAssertFalse(app.buttons["Send"].isEnabled)
        app.buttons["repository-chip"].tap()
        XCTAssertTrue(notes.isSelected)
        app.buttons["Close"].tap()
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "New Workspace draft and project selection"
        image.lifetime = .keepAlways
        add(image)
    }

    @MainActor
    func testTeamOwnedLinksRetainOnlyAuthorizedHistory() throws {
        let app = fixtureApp()
        let base = "build.zeros.ios.alpha://workspace/22222222-2222-4222-8222-222222222222/"
        for id in ["77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"] {
            app.launch()
            app.open(try XCTUnwrap(URL(string: base + id)))
            XCTAssertTrue(app.staticTexts["Not available in this version"].waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["Planning session"].exists)
            XCTAssertFalse(app.buttons["Workspace status"].exists)
            XCTAssertFalse(app.buttons["Try again"].exists)
            app.buttons["Planning session"].tap()
            XCTAssertTrue(app.navigationBars["Planning session"].exists)
            app.terminate()
        }
    }

    @MainActor
    func testFixtureNavigationReturnsToInvokingWorkspace() throws {
        let app = fixtureApp()
        app.launch()
        XCTAssertTrue(app.staticTexts["Zeros Alpha"].waitForExistence(timeout: 10))
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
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
