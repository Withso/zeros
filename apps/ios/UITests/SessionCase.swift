import XCTest

/// What every test of the session screens starts from: the app opened in a `SessionSample`, and pictures named after
/// the approved frame they should match, such as `session-45-question` or `composer-34-photo`.
class SessionCase: XCTestCase {
    @MainActor func launch(_ sample: String = "finished", _ arguments: [String] = [], realNoticeTiming: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-session-sample", sample] + arguments
        app.launchForTest(realNoticeTiming: realNoticeTiming)
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 15), "The sample’s chat didn’t open")
        return app
    }

    /// Observe the two-second tick during the tap, before XCTest finishes waiting for the app to idle.
    @MainActor func checkCopy(_ button: XCUIElement, label: String, line: UInt = #line) {
        XCTAssertEqual(button.label, label, line: line)
        expectation(for: NSPredicate(format: "label == %@", "Copied"), evaluatedWith: button)
        DispatchQueue.main.async { button.tap() }
        waitForExpectations(timeout: 10)
        XCTAssertTrue(button.wait(for: \.label, toEqual: label, timeout: 5), "The tick stayed", line: line)
    }

    @MainActor func openDetailsMenu(_ app: XCUIApplication) {
        let details = app.buttons["Details"].firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 5))
        for _ in 0..<4 where !details.isHittable { app.collectionViews.firstMatch.swipeUp() }
        details.tap()
        XCTAssertTrue(app.buttons["Tools"].firstMatch.waitForExistence(timeout: 5))
    }

    /// Sample the empty leading margin beside the last item and below it, away from text and glass.
    @MainActor func checkSheetGround(_ app: XCUIApplication, at item: XCUIElement, below: Bool = true,
                                             line: UInt = #line) {
        let frame = item.frame
        guard let picture = app.screenshot().image.cgImage else { return XCTFail("Missing sheet", line: line) }
        let scale = CGFloat(picture.width) / app.frame.width
        for y in below ? [frame.midY, frame.maxY + 44] : [frame.midY] {
            let rect = CGRect(x: 18 * scale, y: y * scale, width: 3 * scale, height: 3 * scale)
            guard let patch = picture.cropping(to: rect) else { return XCTFail("Sheet outside screen", line: line) }
            var rgba = [UInt8](repeating: 0, count: 4)
            rgba.withUnsafeMutableBytes { bytes in
                CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?
                    .draw(patch, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            for (actual, expected) in zip(rgba, [28, 28, 30]) {
                XCTAssertLessThanOrEqual(abs(Int(actual) - expected), 3, "Sheet at \(y) has \(rgba)", line: line)
            }
        }
    }

    /// Pulls a list six times and measures the ground right of the bar's first button, where its lines pass.
    @MainActor func checkEndsUnderTitle(_ app: XCUIApplication, in list: XCUIElement, after button: XCUIElement, pulling way: CGFloat,
                                        pulls: Int = 6, picture: String? = nil, line: UInt = #line) throws {
        let beside = CGRect(x: button.frame.maxX + 6, y: button.frame.minY, width: 40, height: button.frame.height)
        let below = CGRect(x: beside.minX, y: beside.maxY + 20, width: app.frame.width - 2 * beside.minX, height: 240)
        var shown = try greys(app, in: below)
        for step in 1...pulls {
            let from = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: way)), withVelocity: .slow,
                       thenHoldForDuration: 0.3)
            XCTAssertLessThan(try greys(app, in: beside).max() ?? 0, 40, "Words show beside the title after \(step) pulls", line: line)
            let now = try greys(app, in: below)
            XCTAssertNotEqual(now, shown, "The list stood still at pull \(step), so no line passed the title", line: line)
            shown = now
            if step == 3, let picture { shoot(app, picture) }
        }
    }

    @MainActor private func greys(_ app: XCUIApplication, in rect: CGRect) throws -> [UInt8] {
        let screen = try XCTUnwrap(app.screenshot().image.cgImage)
        let scale = CGFloat(screen.width) / app.frame.width
        let part = CGRect(x: rect.minX * scale, y: rect.minY * scale, width: rect.width * scale, height: rect.height * scale)
        let picture = try XCTUnwrap(screen.cropping(to: part.integral))
        var greys = [UInt8](repeating: 0, count: picture.width * picture.height)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: picture.width, height: picture.height, bitsPerComponent: 8,
                      bytesPerRow: picture.width, space: CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!,
                      bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(picture, in: CGRect(x: 0, y: 0, width: picture.width, height: picture.height))
        }
        return greys
    }

    /// Keeps a picture of the screen once `element` stands still, or after a short pause.
    @MainActor func shoot(_ app: XCUIApplication, _ name: String, settled element: XCUIElement? = nil) {
        if let element {
            var last = CGRect.null
            let deadline = Date().addingTimeInterval(5)
            while Date() < deadline, element.exists {
                let frame = element.frame
                if frame == last { break }
                last = frame
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
            }
        } else {
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "tour-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }
}

final class SessionFrameTests: SessionCase {
    @MainActor func testFinishedChatOpens() {
        let app = launch()
        shoot(app, "session-01-chat")
    }

    /// Session 13: a workspace opens on its chat, and one swipe from the left edge is Home again.
    @MainActor func testHomeOpensTheChatAndSwipesBack() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launchForTest()
        let row = app.buttons["workspace-44444444-4444-4444-8444-444444444444"]
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        for _ in 1...2 {
            row.tap()
            XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 10), "The chat didn’t open")
            XCTAssertFalse(row.isHittable)
            let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
            XCTAssertTrue(row.waitForExistence(timeout: 10), "The swipe didn’t lead straight to Home")
        }
        shoot(app, "session-13-home-after-the-swipe")
    }

    /// The chat ends under its title: nothing that scrolls up there shows between the title's words, neither sharp nor blurred.
    @MainActor func testTheChatEndsUnderItsTitle() throws {
        let app = launch("long-9")
        XCTAssertTrue(app.buttons["session-title"].firstMatch.waitForExistence(timeout: 5))
        try checkEndsUnderTitle(app, in: app.descendants(matching: .any)["session-timeline"].firstMatch,
                                after: app.navigationBars.buttons.firstMatch, pulling: 50, picture: "session-09-under-the-title")
    }
}
