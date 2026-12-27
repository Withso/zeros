import XCTest

/// The real way in: a picture from Apple's Photos, over Apple's share sheet, into the folder the app reads.
final class ShareExtensionTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func shoot(_ name: String, _ app: XCUIApplication) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-" + name
        shot.lifetime = .keepAlways
        add(shot)
        // Another app's names change with iOS; this says what they are now.
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "composer-" + name + "-tree"
        tree.lifetime = .keepAlways
        add(tree)
    }

    /// The app as it reads what was shared, after it left its last chats for the extension.
    @MainActor private func inbox() -> XCUIElement {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", "share-inbox"]
        app.launch()
        let inbox = app.staticTexts["lab-inbox"]
        let isReady = expectation(for: NSPredicate(format: "label BEGINSWITH 'ready'"), evaluatedWith: inbox)
        wait(for: [isReady], timeout: 30)
        return inbox
    }

    @MainActor func testAPictureFromPhotosReachesTheChatYouPick() {
        _ = inbox()

        let photos = XCUIApplication(bundleIdentifier: "com.apple.mobileslideshow")
        photos.launch()
        // On a new iPhone Photos first shows what's new, some seconds late. Then iOS asks about its notifications, over
        // a picture that still counts as one you can tap.
        let news = photos.buttons["Continue"]
        if news.waitForExistence(timeout: 12) { news.tap() }
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if no.waitForExistence(timeout: 5) { no.tap() }
        let picture = photos.images["PXGGridLayout-Info"].firstMatch, share = photos.buttons["Share"].firstMatch
        XCTAssertTrue(picture.waitForExistence(timeout: 30))
        shoot("31-photos", photos)
        for _ in 0..<3 where !share.exists {
            for title in ["Continue", "Not Now"] where photos.buttons[title].exists { photos.buttons[title].tap() }
            // By its place: on iOS 26.5 a picture in full sight never counts as one you can tap.
            picture.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            _ = share.waitForExistence(timeout: 8)
        }
        XCTAssertTrue(share.exists)
        share.tap()

        let zeros = photos.cells.matching(NSPredicate(format: "label == 'Zeros Alpha'")).firstMatch
        let row = photos.cells
            .matching(NSPredicate(format: "label IN {'Messages', 'Mail', 'Reminders', 'More'}")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        for _ in 0..<4 where !zeros.exists || !zeros.isHittable { row.swipeLeft() }
        shoot("31-share-sheet", photos)
        zeros.tap()

        let chat = photos.buttons.matching(identifier: "share-chat")
            .matching(NSPredicate(format: "label BEGINSWITH 'Bottom bar'")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        chat.tap()
        let number = String(Int.random(in: 100_000...999_999))
        let words = photos.descendants(matching: .any)["share-words"].firstMatch
        words.tap()
        words.typeText("look " + number)
        shoot("32-over-photos", photos)
        let send = photos.buttons["share-send"]
        let isRead = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: send)
        wait(for: [isRead], timeout: 30)
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 10))

        let left = inbox().label
        XCTAssertTrue(left.contains("Bottom bar:") && left.contains(number + ", 1 file"), left)
    }
}
