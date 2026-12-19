import XCTest

final class SignInTests: XCTestCase {
    /// As on the Access board's Update required: the update is the only action, so nothing else this version could do
    /// is offered, Sign out included.
    @MainActor func testUpgradeRequiredOffersOnlyTheUpdate() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-upgrade"]
        app.launch()
        app.buttons["continue"].tap()
        XCTAssertTrue(app.staticTexts["Update required"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["Open TestFlight"].exists)
        XCTAssertFalse(app.buttons["continue"].exists)
        XCTAssertFalse(app.buttons["Sign out"].exists)
    }

    @MainActor func testUnconfiguredBuildDoesNotOfferSignIn() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign-in isn't available in this build"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["continue"].exists)
    }

    @MainActor func testSignInOutcomesAndSignOutClearsBoundIdentity() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in"]
        app.launch()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        XCTAssertTrue(signIn.exists)
        XCTAssertFalse(app.staticTexts["Couldn’t sign in. Try again."].exists)
        let unavailable = app.staticTexts["Sign-in isn't available yet"]
        let denied = app.staticTexts["Sign-in didn’t finish. Try again."]
        XCTAssertFalse(unavailable.exists)
        XCTAssertFalse(denied.exists)
        signIn.tap()
        XCTAssertTrue(denied.waitForExistence(timeout: 5))
        signIn.tap()
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5))
        XCTAssertFalse(denied.exists)
        signIn.tap()
        let bound = app.staticTexts["fixture@example.invalid"]
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
        app.buttons["Sign out other sessions"].tap()
        XCTAssertTrue(app.staticTexts["Other sessions signed out."].waitForExistence(timeout: 5))
        app.buttons["Sign out"].tap()
        XCTAssertTrue(signIn.waitForExistence(timeout: 5))
        XCTAssertFalse(bound.exists)
        try app.performAccessibilityAudit()
    }

    /// A session ended on another device lands on the Access board's Signed out screen, not on Welcome, and signs in
    /// again from there.
    @MainActor func testSessionEndedElsewhereSaysSoAndSignsInAgain() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-ended-elsewhere"]
        app.launch()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        let bound = app.staticTexts["fixture@example.invalid"]
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
        // The next authorised call refreshes, and the provider refuses the ended session.
        app.buttons["Sign out other sessions"].tap()
        XCTAssertTrue(app.staticTexts["This iPhone was signed out from another device."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Signed out"].exists)
        XCTAssertFalse(signIn.exists)
        XCTAssertFalse(app.descendants(matching: .any)["access-toast"].exists)
        // Sign in stays dimmed until the sign-out that led here has finished.
        let again = app.buttons["sign-in-again"]
        let deadline = Date().addingTimeInterval(10)
        while !again.isEnabled, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertTrue(again.isEnabled)
        again.tap()
        XCTAssertTrue(bound.waitForExistence(timeout: 10))
    }

    @MainActor func testDisabledServerAfterExchangeDoesNotOfferRetry() {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in", "-scripted-client-disabled"]
        app.launch()
        let signIn = app.buttons["continue"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        XCTAssertTrue(app.staticTexts["Sign-in isn't available yet"].waitForExistence(timeout: 5))
        XCTAssertFalse(signIn.exists)
        XCTAssertFalse(app.staticTexts["fixture@example.invalid"].exists)
    }
}
