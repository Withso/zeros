import XCTest

final class ComposerLabTests: XCTestCase {
    @MainActor private func launch(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab"] + arguments
        app.launchForTest()
        return app
    }

    @MainActor private func shoot(_ app: XCUIApplication, _ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-lab-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func events(_ app: XCUIApplication) -> String {
        let label = app.descendants(matching: .any)["lab-events"].firstMatch
        return label.exists ? label.label : ""
    }

    @MainActor private func waitForEvent(_ event: String, in app: XCUIApplication, since previous: String = "",
                                        line: UInt = #line) -> String {
        let end = Date().addingTimeInterval(15)
        var last = ""
        repeat {
            let now = events(app)
            if now == last, now.dropFirst(previous.count).contains(event) { return now }
            last = now
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < end
        XCTFail("Expected “\(event)” in the lab log. Saw “\(last)”", line: line)
        return last
    }

    @MainActor private func drag(_ app: XCUIApplication, from: CGPoint, to: CGPoint, hold: Double = 1.5) {
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: from.x, dy: from.y))
            .press(forDuration: 1, thenDragTo: origin.withOffset(CGVector(dx: to.x, dy: to.y)),
                   withVelocity: 250, thenHoldForDuration: hold)
        RunLoop.current.run(until: Date().addingTimeInterval(2))
    }

    @MainActor func testDraggingOutOfThePhotosPanel() throws {
        let app = launch("drop-photos")
        let pictures = try XCTUnwrap(pickerPhotos(app, below: app.buttons["lab-photos"]), "The photo grid didn't settle")
        shoot(app, "1-panel")
        // On first use the grid can be visible before Photos responds to a drag. Check the round trip and
        // restore an empty selection so the drag must deliver a photo on its own.
        let next = pictures[2]
        let photo = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: next.midX, dy: next.midY))
        photo.tap()
        _ = waitForEvent("picked 1", in: app)
        photo.tap()
        _ = waitForEvent("picked 0", in: app)
        dragPhoto(pictures[1], in: app, to: 330)
        let dropped = waitForEvent("landed", in: app)
        shoot(app, "2-dropped")
        let log = XCTAttachment(string: dropped)
        log.name = "composer-lab-events"
        log.lifetime = .keepAlways
        add(log)
        guard dropped.contains("landed") else { return }
        photo.tap()
        _ = waitForEvent("picked 1", in: app, since: dropped)
        shoot(app, "3-picked")
        app.buttons["photos-search"].tap()
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        shoot(app, "4-search")
        let recorded = events(app)
        XCTAssertTrue(recorded.contains("landed") && recorded.dropFirst(dropped.count).contains("picked 1"), recorded)
    }

    @MainActor func testDraggingWithinTheApp() {
        let app = launch("drop")
        XCTAssertTrue(app.images["lab-one"].waitForExistence(timeout: 20))
        for (id, name) in [("lab-one", "5-one"), ("lab-three", "6-three"), ("lab-zip", "7-zip")] {
            let frame = app.images[id].frame
            drag(app, from: CGPoint(x: frame.midX, y: frame.midY), to: CGPoint(x: 200, y: 480))
            shoot(app, name)
        }
        let events = events(app)
        // The zip is refused while it is still in the air.
        XCTAssertEqual(events.split(separator: "\n").filter { $0.hasPrefix("drop ") }.count, 2, events)
        XCTAssertTrue(events.contains("landed 3"), events)
    }
}
