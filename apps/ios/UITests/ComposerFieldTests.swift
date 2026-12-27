import XCTest

final class ComposerFieldTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testPullingTheTopShrinksOnlyTheField() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"]
        app.launch()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 15))
        press(workspace)
        press(app.buttons["session-title"].firstMatch)
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch)
        press(app.buttons["composer-add"])
        press(app.buttons["Another chat"])
        press(app.buttons["chat-chat-2"].firstMatch)
        press(app.buttons["chats-done"])
        let tile = element(app, "composer-tile")
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        let text = app.textViews["composer-text"]
        type((1...22).map(String.init).joined(separator: "\n"), into: text)
        let draft = text.value as? String
        let field = element(app, "composer"), size = app.buttons["composer-size"]
        XCTAssertTrue(size.waitForExistence(timeout: 5))
        let small = field.frame.height
        press(size)
        XCTAssertTrue(eventually { field.frame.height > small + 40 })
        shoot(app, "composer-05-open", settled: field)
        let pull = CGVector(dx: 0, dy: 100)
        let inside = text.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        inside.press(forDuration: 0.05, thenDragTo: inside.withOffset(pull))
        XCTAssertEqual(size.label, "Make the field smaller")
        let top = field.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: 6))
        top.press(forDuration: 0.05, thenDragTo: top.withOffset(pull))
        XCTAssertTrue(eventually { abs(field.frame.height - small) < 1 }, "A pull at the top should shrink the field")
        XCTAssertEqual(size.label, "Make the field larger")
        XCTAssertEqual(text.value as? String, draft)
        XCTAssertTrue(tile.exists && app.showsKeyboard)
        shoot(app, "composer-05-pulled", settled: field)
    }

    @MainActor func testDotsStayInsideTheButtonAtTheLargestSize() throws {
        let app = launch("asks-53", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let more = app.buttons["ask-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        shoot(app, "session-53-largest-text", settled: more)
        let image = try XCTUnwrap(more.screenshot().image.cgImage)
        let w = image.width, h = image.height
        var grey = [UInt8](repeating: 0, count: w * h)
        try grey.withUnsafeMutableBytes { bytes in
            let context = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: w, height: h, bitsPerComponent: 8,
                bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        }
        // The dots have hollow centers. Measure the outer edges against the circle, even in a wider row.
        let middle = h / 2 * w + w / 2, radius = min(w, h) / 2
        let row = grey[(middle - radius)..<(middle + radius)]
        let left = try XCTUnwrap(row.firstIndex { $0 >= 150 })
        let right = try XCTUnwrap(row.lastIndex { $0 >= 150 })
        XCTAssertLessThan(left, middle)
        XCTAssertGreaterThan(right, middle)
        XCTAssertLessThan(max(middle - left, right - middle), radius * 4 / 5)
        press(more)
        XCTAssertTrue(app.buttons["Allow for this chat"].waitForExistence(timeout: 5))
    }
}
