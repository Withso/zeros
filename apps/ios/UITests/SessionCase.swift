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
        let app = launch("text-15")
        let title = app.buttons["session-title"].firstMatch, back = app.navigationBars.buttons.firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        // Between the back button and the title's words, where the chat's lines pass.
        let beside = CGRect(x: back.frame.maxX + 6, y: title.frame.minY, width: 40, height: title.frame.height)
        let list = app.descendants(matching: .any)["session-timeline"].firstMatch
        var lightestInChat = 0
        for step in 1...6 {
            let from = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: 50)), withVelocity: .slow,
                       thenHoldForDuration: 0.3)
            let lightest = try lightestGrey(app, in: beside)
            XCTAssertLessThan(lightest, 30, "Words of the chat show beside the title after \(step) pulls")
            lightestInChat = max(lightestInChat, try lightestGrey(app, in: beside.offsetBy(dx: 0, dy: 80)))
            if step == 3 { shoot(app, "session-15-under-the-title") }
        }
        XCTAssertGreaterThan(lightestInChat, 100, "No words passed there, so nothing was tested")
    }

    @MainActor private func lightestGrey(_ app: XCUIApplication, in rect: CGRect) throws -> Int {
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
        return Int(greys.max() ?? 0)
    }
}
