import XCTest

final class LaunchTests: XCTestCase {
    @MainActor
    func testAlphaLaunchShowsItsOwnIdentity() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Zeros Alpha"].waitForExistence(timeout: 10))
    }
}
