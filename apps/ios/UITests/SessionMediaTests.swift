import XCTest

/// Pictures, photos and files in a chat: frames 18, 20, 21 and 22, and 151 for a sleeping workspace.
final class SessionMediaTests: SessionCase {
    @MainActor private func gone(_ element: XCUIElement, _ message: String) {
        XCTAssertTrue(element.waitForNonExistence(timeout: 5), message)
    }

    @MainActor func testAPictureFromTheAgent() {
        let app = launch("picture-18")
        let picture = app.buttons["session-picture"].firstMatch
        XCTAssertTrue(picture.waitForExistence(timeout: 10))
        shoot(app, "session-18-picture", settled: picture)
        // As wide as the text and in its own proportions: 350 to 330.
        XCTAssertEqual(picture.frame.height / picture.frame.width, 330.0 / 350, accuracy: 0.02)
        picture.tap()
        let close = app.buttons["viewer-close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5), "A tap opens it large")
        XCTAssertFalse(app.staticTexts["viewer-count"].exists, "One picture alone has no count")
        close.tap()
        gone(close, "The picture closes")
    }

    @MainActor func testPhotosAndAFileAboveYourMessage() {
        let app = launch("photos-20")
        let photos = app.buttons.matching(identifier: "session-photo")
        XCTAssertTrue(photos.element(boundBy: 2).waitForExistence(timeout: 10))
        shoot(app, "session-20-photos", settled: photos.element(boundBy: 2))
        XCTAssertEqual(photos.count, 3)
        XCTAssertEqual(photos.element(boundBy: 0).frame.width, 92, accuracy: 1)
        let file = app.buttons["session-file"].firstMatch
        XCTAssertTrue(file.label.contains("spacing.md") && file.label.contains("4 KB"), file.label)
        XCTAssertGreaterThanOrEqual(file.frame.height, 44)
    }

    @MainActor func testMoreThanThreePhotosMoveSideways() {
        let app = launch("photos-20-many")
        let photos = app.buttons.matching(identifier: "session-photo")
        let first = photos.element(boundBy: 0), last = photos.element(boundBy: 4)
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        shoot(app, "session-20-many-photos", settled: first)
        let screen = app.windows.firstMatch.frame
        XCTAssertGreaterThan(last.frame.maxX, screen.maxX)
        XCTAssertEqual(first.frame.minY, last.frame.minY, accuracy: 1)
        photos.element(boundBy: 2).swipeLeft()
        shoot(app, "session-20-many-photos-end", settled: last)
        XCTAssertLessThanOrEqual(last.frame.maxX, screen.maxX)
    }

    @MainActor func testAPhotoOpensTurnsToTheNextAndCloses() {
        let app = launch("photo-21")
        let photos = app.buttons.matching(identifier: "session-photo")
        XCTAssertTrue(photos.element(boundBy: 1).waitForExistence(timeout: 10))
        photos.element(boundBy: 1).tap()
        let count = app.staticTexts["viewer-count"], close = app.buttons["viewer-close"].firstMatch
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertEqual(count.label, "2 of 3")
        shoot(app, "session-21-photo", settled: close)
        app.swipeLeft()
        let third = expectation(for: NSPredicate(format: "label == %@", "3 of 3"), evaluatedWith: count)
        wait(for: [third], timeout: 5)
        // A tap hides the bars, and the next one brings them back.
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        middle.tap()
        gone(close, "A tap hides the bars")
        middle.tap()
        XCTAssertTrue(close.waitForExistence(timeout: 5), "The next tap brings the bars back")
        close.tap()
        gone(count, "The viewer closes")
        XCTAssertTrue(photos.element(boundBy: 1).isHittable, "The chat is back")
    }

    @MainActor func testPullingAPhotoDownClosesIt() {
        let app = launch("photo-21")
        let photo = app.buttons.matching(identifier: "session-photo").element(boundBy: 0)
        XCTAssertTrue(photo.waitForExistence(timeout: 10))
        photo.tap()
        let close = app.buttons["viewer-close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        app.swipeDown(velocity: .fast)
        gone(close, "Pulling down closes it")
    }

    @MainActor func testAFileOpensAndCloses() {
        let app = launch("file-22")
        let file = app.buttons["session-file"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 10))
        file.tap()
        let code = app.textViews["file-code"].firstMatch
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        shoot(app, "session-22-file", settled: code)
        XCTAssertTrue((code.value as? String ?? "").contains("struct ActivityLead: View {"))
        XCTAssertTrue(app.staticTexts["ActivityLead.swift"].firstMatch.exists)
        XCTAssertTrue(app.buttons["file-share"].firstMatch.isEnabled)
        app.buttons["Close"].firstMatch.tap()
        gone(code, "The file closes")
    }

    @MainActor func testAFileWhileTheWorkspaceSleeps() {
        let app = launch("file-asleep")
        let file = app.buttons["session-file"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 10))
        file.tap()
        let start = app.buttons["file-start"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["The workspace is asleep"].firstMatch.exists)
        shoot(app, "session-151-asleep", settled: start)
    }

    @MainActor func testAPictureWhileTheWorkspaceSleeps() {
        let app = launch("picture-asleep")
        let card = app.buttons["session-file"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.contains("The workspace is asleep"), card.label)
        shoot(app, "session-18-asleep", settled: card)
        card.tap()
        XCTAssertTrue(app.buttons["file-start"].firstMatch.waitForExistence(timeout: 5), "Its page has the button that starts the workspace")
    }
}
