import XCTest

final class SignInTests: XCTestCase {
    @MainActor func testUnconfiguredBuildDoesNotOfferSignIn() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign-in isn't available in this build"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Sign in"].exists)
    }

    @MainActor func testCancelledLoginReturnsQuietlyAndSignOutClearsBoundIdentity() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-scripted-sign-in"]
        app.launch()
        let signIn = app.buttons["Sign in"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 10))
        signIn.tap()
        XCTAssertTrue(signIn.exists)
        XCTAssertFalse(app.staticTexts["Couldn’t sign in. Try again."].exists)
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
}
