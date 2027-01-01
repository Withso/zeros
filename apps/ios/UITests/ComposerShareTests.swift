import UIKit
import XCTest

/// The share extension's small sheet with made-up chats. The extension itself is tried in ShareExtension/UITests.
final class ComposerShareTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ name: String, largest: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", name]
        if largest {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launchForTest()
        if name == "share-session" {
            let create = app.buttons["share-new-session"]
            XCTAssertTrue(create.waitForExistence(timeout: 20))
            create.tap()
        }
        XCTAssertTrue(app.buttons["share-send"].waitForExistence(timeout: 20))
        return app
    }

    @MainActor private func shoot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-32-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func chat(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(identifier: "share-chat")
            .matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
    }

    @MainActor func testAPictureWithWordsGoesIntoTheChatYouPick() {
        let app = launch("share-32")
        XCTAssertTrue(app.staticTexts["Add to a chat"].exists)
        XCTAssertTrue(chat("Working rows", in: app).isSelected)
        XCTAssertTrue(chat("Parity executor", in: app).label.contains("2 hours ago"))
        shoot("sheet")

        chat("Bottom bar", in: app).tap()
        XCTAssertTrue(chat("Bottom bar", in: app).isSelected)
        XCTAssertFalse(chat("Working rows", in: app).isSelected)

        let words = app.descendants(matching: .any)["share-words"].firstMatch
        words.tap()
        words.typeText("look")
        checkShareLayout(in: app, writingToChat: true)
        shoot("words")
        app.buttons["share-send"].tap()
        let sent = app.staticTexts["lab-sent"]
        XCTAssertTrue(sent.waitForExistence(timeout: 5))
        XCTAssertEqual(sent.label.lowercased(), "bottom bar: look, 1 file")
    }

    // Both labels use the regular empty field's secondary ink. Compare their
    // rendered letters so a system prompt tint cannot silently dim just one.
    @MainActor func testEmptyShareUsesTheRegularPlaceholderGray() throws {
        func brightestInk(_ element: XCUIElement) throws -> Int {
            let image = try XCTUnwrap(element.screenshot().image.cgImage)
            let gray = try XCTUnwrap(CGContext(data: nil, width: image.width, height: image.height,
                                               bitsPerComponent: 8, bytesPerRow: image.width,
                                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
            gray.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            let pixels = try XCTUnwrap(gray.data).assumingMemoryBound(to: UInt8.self)
            return Int(try XCTUnwrap(UnsafeBufferPointer(start: pixels, count: image.width * image.height).max()))
        }
        for name in ["share-32", "share-session"] {
            let app = launch(name)
            let words = app.descendants(matching: .any)["share-words"].firstMatch
            let notice = app.staticTexts["Sends when you open Zeros."].firstMatch
            waitUntilStill(words)
            XCTAssertTrue(words.isHittable && notice.isHittable)
            XCTAssertEqual(try brightestInk(words), try brightestInk(notice), accuracy: 8)
            app.terminate()
        }
    }

    @MainActor func testWritingAtLargestTextKeepsTheNoticeClearOfChats() {
        writeAtLargestText(toChat: true)
    }

    @MainActor func testWritingANewSessionAtLargestTextKeepsThePictureInView() {
        writeAtLargestText(toChat: false)
    }

    @MainActor private func writeAtLargestText(toChat: Bool) {
        let app = launch(toChat ? "share-32" : "share-session", largest: true)
        let words = app.descendants(matching: .any)["share-words"].firstMatch
        let notice = app.staticTexts["Sends when you open Zeros."].firstMatch
        let tile = app.descendants(matching: .any)["share-tile"].firstMatch
        let send = app.buttons["share-send"]
        let editor = app.scrollViews["share-editor"].firstMatch
        let list = app.collectionViews.containing(.button, identifier: "share-chat").firstMatch
        let keyboard = app.keyboards.firstMatch
        let prefix = toChat ? "" : "session-"
        XCTAssertTrue(notice.wait(for: \.isHittable, toEqual: true, timeout: 5))
        words.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        for key in ["h", "i"] {
            let letter = keyboard.keys.matching(NSPredicate(format: "label ==[c] %@", key)).firstMatch
            XCTAssertTrue(letter.wait(for: \.isHittable, toEqual: true, timeout: 5))
            letter.tap()
        }
        let complete = NSPredicate(format: "identifier == 'share-words' AND value ==[c] 'hi'")
        XCTAssertTrue(app.descendants(matching: .any).matching(complete).firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(notice.waitForNonExistence(timeout: 5))
        waitUntilStill(send)
        XCTAssertTrue(app.showsKeyboard)
        XCTAssertEqual((words.value as? String)?.lowercased(), "hi")
        XCTAssertTrue(words.isHittable && send.isHittable)
        XCTAssertTrue(editor.exists && tile.exists)
        XCTAssertTrue(app.buttons["Remove Photo.png"].isHittable)
        XCTAssertEqual(tile.frame.height, 64, accuracy: 0.001)
        XCTAssertTrue(app.frame.contains(tile.frame))
        XCTAssertLessThanOrEqual(editor.frame.minX, tile.frame.minX)
        XCTAssertLessThanOrEqual(tile.frame.maxX, editor.frame.maxX)
        XCTAssertLessThanOrEqual(editor.frame.minY, tile.frame.minY)
        XCTAssertLessThanOrEqual(tile.frame.maxY, words.frame.minY)
        XCTAssertLessThanOrEqual(words.frame.maxY, min(editor.frame.maxY, keyboard.frame.minY))
        XCTAssertLessThanOrEqual(send.frame.maxY, keyboard.frame.minY)
        if toChat {
            XCTAssertTrue(list.exists)
            XCTAssertGreaterThan(list.frame.height, 0)
            XCTAssertLessThanOrEqual(list.frame.maxY, editor.frame.minY)
            XCTAssertLessThan(list.frame.maxY, tile.frame.minY)
        } else {
            XCTAssertTrue(app.buttons["share-options"].isHittable)
            XCTAssertLessThanOrEqual(words.frame.maxY, app.buttons["share-options"].frame.minY)
        }
        shoot(prefix + "words-largest")

        app.buttons["share-dismiss-keyboard"].tap()
        XCTAssertTrue(notice.wait(for: \.isHittable, toEqual: true, timeout: 5))
        waitUntilStill(send)
        XCTAssertFalse(app.showsKeyboard)
        XCTAssertEqual((words.value as? String)?.lowercased(), "hi")
        XCTAssertLessThan(notice.frame.maxY, words.frame.minY)
        if toChat {
            XCTAssertLessThan(list.frame.maxY, notice.frame.minY)
            XCTAssertLessThan(notice.frame.maxY, editor.frame.minY)
        } else {
            XCTAssertLessThan(notice.frame.maxY, tile.frame.minY)
        }
        shoot(prefix + "blur-largest")
    }

    @MainActor func testSearchFindsAChat() {
        let app = launch("share-32")
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("parity")
        XCTAssertTrue(chat("Bottom bar", in: app).waitForNonExistence(timeout: 5))
        chat("Parity executor", in: app).tap()
        XCTAssertTrue(chat("Parity executor", in: app).isSelected)
        shoot("search")
        app.buttons["share-send"].tap()
        XCTAssertTrue(app.staticTexts["lab-sent"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["lab-sent"].label, "Parity executor: , 1 file")
    }

    @MainActor func testSendWaitsForAFileAndLeavesOutWhatCantGo() {
        let app = launch("share-32-tiles")
        XCTAssertTrue(app.buttons["Remove notes.pdf"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["share-send"].isEnabled)
        shoot("tiles")
        let film = app.buttons["Remove film.mov"]
        for _ in 0..<4 where !film.isShown { app.descendants(matching: .any)["share-tile"].firstMatch.swipeLeft() }
        shoot("tiles-end")
        film.tap()
        XCTAssertTrue(film.waitForNonExistence(timeout: 5))
        app.buttons["share-send"].tap()
        XCTAssertTrue(app.staticTexts["lab-sent"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.staticTexts["lab-sent"].label, "Working rows: , 2 file")
    }
}

extension XCTestCase {
    @MainActor func checkShareLayout(in host: XCUIApplication, writingToChat: Bool) {
        let notice = host.staticTexts["Sends when you open Zeros."].firstMatch
        let tile = host.descendants(matching: .any)["share-tile"].firstMatch
        let words = host.descendants(matching: .any)["share-words"].firstMatch
        let send = host.buttons["share-send"].firstMatch
        XCTAssertTrue(host.keyboards.firstMatch.waitForExistence(timeout: 5))
        waitUntilStill(send)
        XCTAssertTrue(host.showsKeyboard)
        XCTAssertTrue(notice.isHittable)
        XCTAssertTrue(words.isHittable && send.isHittable)
        if writingToChat {
            // Rows can be partly scrolled out of view. The list itself must stop above the notice.
            let list = host.collectionViews.containing(.button, identifier: "share-chat").firstMatch
            XCTAssertTrue(list.exists)
            XCTAssertGreaterThan(list.frame.height, 0)
            XCTAssertLessThan(list.frame.maxY, notice.frame.minY)
            let editor = host.scrollViews["share-editor"].firstMatch
            XCTAssertTrue(editor.exists)
            XCTAssertLessThan(notice.frame.maxY, editor.frame.minY)
        } else {
            XCTAssertFalse(host.buttons["share-new-session"].exists)
            XCTAssertTrue(host.buttons["share-options"].isHittable)
            XCTAssertTrue(tile.exists)
            XCTAssertLessThan(notice.frame.maxY, tile.frame.minY)
            XCTAssertLessThanOrEqual(tile.frame.maxY, words.frame.minY)
        }
        XCTAssertLessThan(notice.frame.maxY, words.frame.minY)
        XCTAssertLessThanOrEqual(send.frame.maxY, host.keyboards.firstMatch.frame.minY)
    }
}
