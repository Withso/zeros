import XCTest

final class DesignGalleryTests: XCTestCase {
    @MainActor func testGalleryChromeAndRowSemantics() {
        let app = XCUIApplication()
        app.launchArguments = ["-design-gallery"]
        app.launchForTest()
        XCTAssertTrue(app.staticTexts["Design gallery"].waitForExistence(timeout: 10))
        XCTAssertTrue(
            app.descendants(matching: .any)["Choose a release target, Needs input, runtime"].exists)
        XCTAssertTrue(app.buttons["New workspace"].exists)
        app.buttons["New workspace"].tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 3))
        app.buttons["Done"].tap()
        // iOS 27 calls it hittable also behind the bar at the bottom.
        let bar = app.buttons["Search"].frame.minY
        for _ in 0..<4 where app.buttons["Workspace context"].frame.maxY > bar { app.swipeUp() }
        app.buttons["Workspace context"].tap()
        XCTAssertTrue(app.buttons["New session"].exists)
        app.buttons["Search"].tap()
        XCTAssertTrue(app.buttons["New workspace"].exists)
    }

    @MainActor func testAnimationSwitchAcceptsTapsAcrossItsFullHeight() {
        let app = XCUIApplication()
        app.launchArguments = ["-design-gallery"]
        app.launchForTest()
        let control = app.descendants(matching: .any).matching(identifier: "Animate working rows")
            .firstMatch
        XCTAssertTrue(control.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(control.frame.height, 44)
        let origin = control.coordinate(withNormalizedOffset: .zero)
        let working = app.descendants(matching: .any)["Refine the command menu, Working, studio"]
        let idle = app.descendants(matching: .any)["Refine the command menu, Idle, studio"]
        XCTAssertTrue(working.exists)
        origin.withOffset(CGVector(dx: control.frame.width - 24, dy: control.frame.height / 2 - 19))
            .tap()
        XCTAssertTrue(idle.waitForExistence(timeout: 3))
        origin.withOffset(CGVector(dx: control.frame.width - 24, dy: control.frame.height / 2 + 19))
            .tap()
        XCTAssertTrue(working.waitForExistence(timeout: 3))
    }

    @MainActor func testStressListScrollsAndKeepsComposeTappable() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-design-gallery", "-AppleLanguages", "(ar)", "-AppleTextDirection", "YES",
        ]
        app.launchForTest()
        app.buttons["Gallery sections"].tap()
        app.buttons["500 workspaces"].tap()
        let first = app.descendants(matching: .any)[
            "Workspace 1, Working, repository-with-a-long-name-for-layout-testing"]
        XCTAssertTrue(first.isHittable)
        for _ in 0..<4 { app.swipeUp() }
        XCTAssertFalse(first.isHittable)
        let compose = app.buttons["New workspace"]
        XCTAssertTrue(compose.isHittable)
        XCTAssertGreaterThanOrEqual(compose.frame.width, 44)
        XCTAssertGreaterThanOrEqual(compose.frame.height, 44)
    }
}
