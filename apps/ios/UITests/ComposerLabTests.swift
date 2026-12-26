import XCTest

final class ComposerLabTests: XCTestCase {
    @MainActor private func launch(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab"] + arguments
        app.launch()
        return app
    }

    @MainActor private func shoot(_ app: XCUIApplication, _ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-lab-" + name
        shot.lifetime = .keepAlways
        add(shot)
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "composer-lab-" + name + "-tree"
        tree.lifetime = .keepAlways
        add(tree)
    }

    @MainActor private func events(_ app: XCUIApplication) -> String { app.staticTexts["lab-events"].label }

    @MainActor private func drag(_ app: XCUIApplication, from: CGPoint, to: CGPoint, hold: Double = 1.5) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: from.x, dy: from.y))
            .press(forDuration: 1, thenDragTo: origin.withOffset(CGVector(dx: to.x, dy: to.y)),
                   withVelocity: 250, thenHoldForDuration: hold)
        RunLoop.current.run(until: Date().addingTimeInterval(2))
    }

    /// Fails on purpose at its end: only a failed test keeps its film.
    @MainActor func testDraggingOutOfThePhotosPanel() {
        let app = launch("drop-photos")
        XCTAssertTrue(app.buttons["photos-close"].waitForExistence(timeout: 20))
        // Apple says once on every iPhone that the app sees only what you pick.
        if app.buttons["OK"].waitForExistence(timeout: 4) { app.buttons["OK"].tap() }
        RunLoop.current.run(until: Date().addingTimeInterval(4))
        shoot(app, "1-panel")
        let height = app.frame.height
        drag(app, from: CGPoint(x: 200, y: height - 270), to: CGPoint(x: 200, y: 330))
        shoot(app, "2-dropped")
        let log = XCTAttachment(string: events(app))
        log.name = "composer-lab-events"
        log.lifetime = .keepAlways
        add(log)
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 330, dy: height - 270)).tap()
        shoot(app, "3-picked")
        app.buttons["photos-search"].tap()
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        shoot(app, "4-search")
        XCTAssertTrue(events(app).contains("landed"), events(app))
        XCTFail("film: " + events(app))
    }

    @MainActor func testDraggingWithinTheApp() {
        let app = launch("drop")
        XCTAssertTrue(app.images["lab-one"].waitForExistence(timeout: 20))
        for (id, name) in [("lab-one", "5-one"), ("lab-three", "6-three"), ("lab-zip", "7-zip")] {
            let frame = app.images[id].frame
            drag(app, from: CGPoint(x: frame.midX, y: frame.midY), to: CGPoint(x: 200, y: 480))
            shoot(app, name)
        }
        XCTFail("film: " + events(app))
    }
}
