import UIKit
import XCTest

final class ComposerFieldTests: SessionAsksCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func planning(_ arguments: String...) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        app.launchForTest()
        let workspace = app.buttons["workspace-33333333-aaaa-4333-8333-333333333333"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 15))
        press(workspace)
        press(app.buttons["session-title"].firstMatch)
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Planning session'")).firstMatch)
        XCTAssertTrue(app.buttons["All chats"].waitForNonExistence(timeout: 5))
        return app
    }

    @MainActor func testCopyingAMessageReplacesThePicture() {
        let app = planning("-fixture-copied-picture")
        let paste = app.descendants(matching: .any)["Paste"].firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 10))
        let message = element(app, "message-text")
        for _ in 0..<3 where !message.exists || !message.isHittable { app.swipeDown(velocity: .fast) }
        hold(message)
        press(app.buttons["Copy"].firstMatch)
        XCTAssertTrue(app.buttons["Select text"].firstMatch.waitForNonExistence(timeout: 5))
        shoot(app, "composer-25-after-copy")
        XCTAssertTrue(paste.waitForNonExistence(timeout: 5))
    }

    @MainActor private func pullTop(_ field: XCUIElement) {
        let top = field.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: 6))
        top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 100)))
    }

    @MainActor func testPullingTheTopShrinksOnlyTheField() {
        let app = planning()
        press(app.buttons["composer-add"])
        press(app.buttons["Another chat"])
        let chat = app.buttons["chat-chat-2"].firstMatch
        let heading = words(app, "This workspace")
        XCTAssertTrue(heading.waitForExistence(timeout: 10))
        waitUntilStill(heading)
        let search = app.searchFields.firstMatch
        // The native search drawer leaves less space above the first section on iOS 27.
        let expectedGap: CGFloat = if #available(iOS 27, *) { 61.5 } else { 71 }
        XCTAssertEqual(heading.frame.midY - search.frame.midY, expectedGap, accuracy: 5)
        press(chat)
        XCTAssertTrue(chat.isSelected)
        shoot(app, "add-chat", settled: chat)
        press(app.buttons["chats-done"])
        let tile = element(app, "composer-tile")
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        let text = app.textViews["composer-text"]
        let lines = (2...30).map(String.init).joined(separator: "\n")
        type("12345\n" + lines, into: text)
        let field = element(app, "composer"), size = app.buttons["composer-size"]
        XCTAssertTrue(size.waitForExistence(timeout: 5))
        let small = field.frame.height
        press(size)
        XCTAssertTrue(eventually { field.frame.height > small + 40 })
        shoot(app, "composer-05-open", settled: field)
        // Only scrolling the words all the way up can bring the first number within reach.
        text.swipeDown(velocity: .fast)
        text.swipeDown(velocity: .fast)
        shoot(app, "composer-05-scrolled")
        XCTAssertEqual(size.label, "Make the field smaller")
        text.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 36, dy: 12)).doubleTap()
        text.typeText("8")
        let draft = "8\n" + lines
        XCTAssertEqual(text.value as? String, draft)
        pullTop(field)
        XCTAssertTrue(eventually { abs(field.frame.height - small) < 1 }, "A pull at the top should shrink the field")
        XCTAssertEqual(size.label, "Make the field larger")
        XCTAssertEqual(text.value as? String, draft)
        XCTAssertTrue(tile.exists && app.showsKeyboard)
        shoot(app, "composer-05-pulled", settled: field)
    }

    @MainActor private func selectGreen() -> (XCUIApplication, XCUICoordinate) {
        let app = planning()
        if app.buttons["composer-field"].exists { app.buttons["composer-field"].tap() }
        let text = app.textViews["composer-text"]
        type("Red green blue\n2\n3\n4\n5\n6\n7\n8", into: text)
        let size = app.buttons["composer-size"]
        press(size)
        XCTAssertTrue(eventually { text.frame.height > 175 })
        XCTAssertFalse(element(app, "composer-tile").exists)
        let start = text.coordinate(withNormalizedOffset: .zero)
        let left = 16 + ("Red " as NSString).size(withAttributes: [.font: UIFont.preferredFont(forTextStyle: .body)]).width
        start.withOffset(CGVector(dx: left + 13, dy: 12)).doubleTap()
        shoot(app, "composer-05-handle")
        return (app, start.withOffset(CGVector(dx: left, dy: -6)))
    }

    @MainActor func testPullingTheHandleDoesNotShrinkTheField() {
        let (app, handle) = selectGreen()
        handle.press(forDuration: 0.2, thenDragTo: handle.withOffset(CGVector(dx: 0, dy: 100)))
        shoot(app, "composer-05-handle-down")
        XCTAssertEqual(app.buttons["composer-size"].label, "Make the field smaller")
        XCTAssertTrue(app.showsKeyboard)
    }

    @MainActor func testTheFirstSelectionHandleAboveTheWordsMovesWithoutATile() {
        let (app, handle) = selectGreen()
        let text = app.textViews["composer-text"], size = app.buttons["composer-size"]
        let start = text.coordinate(withNormalizedOffset: .zero)
        handle.press(forDuration: 0.2, thenDragTo: start.withOffset(CGVector(dx: 16, dy: 10)))
        shoot(app, "composer-05-moved")
        text.typeText("9")
        XCTAssertEqual(text.value as? String, "9 blue\n2\n3\n4\n5\n6\n7\n8")
        XCTAssertEqual(size.label, "Make the field smaller")
        pullTop(element(app, "composer"))
        XCTAssertTrue(eventually { size.label == "Make the field larger" && app.showsKeyboard })
    }

    @MainActor func testPullingTheTopWithSuggestionsOpen() {
        let app = launch("composer-5")
        let field = element(app, "composer"), size = app.buttons["composer-size"]
        let text = app.textViews["composer-text"], list = element(app, "composer-list")
        press(size)
        XCTAssertTrue(eventually { text.frame.height > 180 })
        app.typeText(" @act")
        XCTAssertTrue(list.waitForExistence(timeout: 10))
        shoot(app, "composer-05-open-list", settled: field)
        let draft = text.value as? String
        pullTop(field)
        XCTAssertTrue(eventually { size.label == "Make the field larger" })
        XCTAssertTrue(list.exists && app.showsKeyboard)
        XCTAssertEqual(text.value as? String, draft)
        shoot(app, "composer-05-pulled-list", settled: field)
    }

    @MainActor func testDotsStayInsideTheButtonAtTheLargestSize() throws {
        let app = launch("asks-53", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let more = app.buttons["ask-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        for _ in 0..<6 where !more.isHittable { element(app, "ask-approval").swipeUp(velocity: .slow) }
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
        XCTAssertTrue(app.buttons["Allow all commands in this chat"].waitForExistence(timeout: 5))
    }
}
