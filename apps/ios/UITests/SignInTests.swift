import XCTest

final class SignInTests: XCTestCase {
    /// As on the Access board's Update required: the update is the only way on, so its popup comes back.
    @MainActor func testUpgradeRequiredOffersOnlyTheUpdate() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-upgrade"]
        app.launchForTest()
        app.buttons["continue"].tap()
        let update = app.alerts["Update Zeros"]
        XCTAssertTrue(update.waitForExistence(timeout: 5))
        XCTAssertTrue(update.staticTexts["This version no longer works."].exists)
        XCTAssertEqual(update.buttons.allElementsBoundByIndex.map(\.label), ["Update"])
        XCTAssertFalse(app.buttons["continue"].exists)
        update.buttons["Update"].tap()
        _ = update.waitForNonExistence(timeout: 2)
        XCTAssertTrue(update.waitForExistence(timeout: 5))
    }

    /// The server refuses this version while the app is open: whatever stood over Home goes, and the popup stands there.
    @MainActor func testAVersionThatStopsWorkingAsksForTheUpdateOverHome() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-outdated"]
        app.launchForTest()
        app.buttons["continue"].tap()
        let workspace = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 10))
        app.buttons["New Workspace"].tap()
        let update = app.alerts["Update Zeros"]
        XCTAssertTrue(update.waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["workspace-draft"].firstMatch.waitForNonExistence(timeout: 5))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "tour-access-07-update-required"
        shot.lifetime = .keepAlways
        add(shot)
        update.buttons["Update"].tap()
        _ = update.waitForNonExistence(timeout: 2)
        XCTAssertTrue(update.waitForExistence(timeout: 5))
    }

    /// Signing in while the account waits for its deletion: it can be restored, or left by signing out.
    @MainActor func testAnAccountThatWaitsForItsDeletionIsRestored() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-deletion"]
        app.launchForTest()
        app.buttons["continue"].tap()
        let restore = app.buttons["Restore account"]
        XCTAssertTrue(restore.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Your account will be'")).firstMatch.exists)
        try app.performAccessibilityAudit { $0.readsWellOnGlass }
        app.buttons["Organization"].tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        app.buttons["Sign out"].tap()
        XCTAssertTrue(app.buttons["continue"].waitForExistence(timeout: 5))
        app.buttons["continue"].tap()
        XCTAssertTrue(restore.waitForExistence(timeout: 5))
        restore.tap()
        XCTAssertTrue(app.staticTexts["fixture@example.invalid"].waitForExistence(timeout: 10))
    }

    /// The start plays once over the first screen, then leaves it to be used.
    @MainActor func testTheStartLeavesTheFirstScreen() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-start-animation"]
        app.launchForTest()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["Terms"].firstMatch.isHittable)
        signIn.tap()
        XCTAssertTrue(signIn.exists)
    }

    @MainActor func testUnconfiguredBuildDoesNotOfferSignIn() {
        let app = XCUIApplication()
        app.launchForTest()
        XCTAssertTrue(app.staticTexts["Sign-in isn't available in this build"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["continue"].exists)
    }

    @MainActor func testSignInOutcomesAndSignOutClearsBoundIdentity() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in"]
        app.launchForTest()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        XCTAssertTrue(signIn.exists)
        // Closing the page says nothing. A refusal and a page that never answered say the same.
        let failed = app.staticTexts["Sign-in didn’t finish"]
        XCTAssertFalse(failed.exists)
        signIn.tap()
        XCTAssertTrue(failed.waitForExistence(timeout: 5))
        signIn.tap()
        XCTAssertTrue(failed.waitForExistence(timeout: 5))
        signIn.tap()
        let bound = app.staticTexts["fixture@example.invalid"]
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
        app.buttons["Sign out other sessions"].tap()
        XCTAssertTrue(app.staticTexts["Other sessions signed out"].waitForExistence(timeout: 5))
        app.buttons["Sign out"].tap()
        XCTAssertTrue(signIn.waitForExistence(timeout: 5))
        XCTAssertFalse(bound.exists)
        try app.performAccessibilityAudit { $0.readsWellOnGlass }
    }

    /// A session ended on another device: the first screen says so, and signs in again.
    @MainActor func testSessionEndedElsewhereSaysSoAndSignsInAgain() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-ended-elsewhere"]
        app.launchForTest()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        let bound = app.staticTexts["fixture@example.invalid"]
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
        // The next authorised call refreshes, and the provider refuses the ended session.
        app.buttons["Sign out other sessions"].tap()
        XCTAssertTrue(app.staticTexts["Signed out from another device"].waitForExistence(timeout: 10))
        // The button waits until the sign-out that led here has finished.
        let deadline = Date().addingTimeInterval(10)
        while !signIn.isEnabled, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertTrue(signIn.isEnabled)
        signIn.tap()
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
    }

    @MainActor func testDisabledServerAfterExchangeDoesNotOfferRetry() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-client-disabled"]
        app.launchForTest()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        XCTAssertTrue(app.staticTexts["Sign-in isn't available yet"].waitForExistence(timeout: 5))
        XCTAssertFalse(signIn.exists)
        XCTAssertFalse(app.staticTexts["fixture@example.invalid"].exists)
    }
}
