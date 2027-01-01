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

    @MainActor private func fromPhotos() -> XCUIApplication {
        let photos = XCUIApplication(bundleIdentifier: "com.apple.mobileslideshow")
        photos.launch()
        // On a new iPhone Photos first shows what's new, some seconds late. Then iOS asks about its notifications, over
        // a picture that still counts as one you can tap.
        let news = photos.buttons["Continue"]
        if news.waitForExistence(timeout: 12) { news.tap() }
        let no = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Don’t Allow"]
        if no.waitForExistence(timeout: 5) { no.tap() }
        // Photos can restore the last picture instead of opening the library.
        let picture = photos.images["PXGGridLayout-Info"].firstMatch
        let share = photos.buttons.matching(NSPredicate(
            format: "identifier == 'PUOneUpBarButtonItemIdentifierShare' OR label == 'Share'")).firstMatch
        let ready = photos.descendants(matching: .any).matching(NSPredicate(
            format: "identifier IN {'PXGGridLayout-Info', 'PUOneUpBarButtonItemIdentifierShare'} OR label == 'Share'"))
        XCTAssertTrue(ready.firstMatch.waitForExistence(timeout: 30))
        shoot("31-photos", photos)
        for _ in 0..<3 where !share.exists {
            for title in ["Continue", "Not Now"] where photos.buttons[title].exists { photos.buttons[title].tap() }
            guard !share.exists, picture.exists else { break }
            // By its place: on iOS 26.5 a picture in full sight never counts as one you can tap.
            picture.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            _ = share.waitForExistence(timeout: 8)
        }
        XCTAssertTrue(share.wait(for: \.isHittable, toEqual: true, timeout: 10))
        share.tap()

        let zeros = photos.cells.matching(NSPredicate(format: "label == 'Zeros Alpha'")).firstMatch
        let row = photos.cells
            .matching(NSPredicate(format: "label IN {'Messages', 'Mail', 'Reminders', 'More'}")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        for _ in 0..<4 where !zeros.exists || !zeros.isHittable { row.swipeLeft() }
        shoot("31-share-sheet", photos)
        zeros.tap()
        return photos
    }

    @MainActor func testAPictureFromPhotosReachesTheChatYouPick() {
        _ = inbox()
        let photos = fromPhotos()
        let chat = photos.buttons.matching(identifier: "share-chat")
            .matching(NSPredicate(format: "label BEGINSWITH 'Bottom bar'")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 20))
        chat.tap()
        let number = String(Int.random(in: 100_000...999_999))
        let words = photos.descendants(matching: .any)["share-words"].firstMatch
        words.tap()
        words.typeText("look " + number)
        let send = photos.buttons["share-send"]
        let isRead = expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: send)
        wait(for: [isRead], timeout: 30)
        checkShareLayout(in: photos, writingToChat: true)
        shoot("32-over-photos", photos)
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 10))

        let left = inbox().label
        XCTAssertTrue(left.contains("Bottom bar:") && left.contains(number + ", 1 file"), left)
    }

    @MainActor private func tour(_ step: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "tour-share-" + step
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor func testNewSessionWaitsInPhotosThenOpensBesideTheDraft() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-fixture-share", "-fixture-slow-create"]
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchEnvironment["PROJECTS_EXAMPLE"] = "one"
        app.launch()
        let home = app.buttons["New Workspace"]
        XCTAssertTrue(home.waitForExistence(timeout: 20))
        home.tap()
        let draft = app.descendants(matching: .any)["workspace-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        draft.tap()
        draft.typeText("Keep at home")
        let options = app.buttons["session-options"]
        XCTAssertTrue(options.waitForExistence(timeout: 10))
        let ready = expectation(for: NSPredicate(format: "label CONTAINS 'Docs' AND label CONTAINS 'Opus'"), evaluatedWith: options)
        wait(for: [ready], timeout: 10)
        app.buttons["close-new-session"].tap()
        XCTAssertTrue(home.waitForExistence(timeout: 10))

        let photos = fromPhotos()
        let create = photos.buttons["share-new-session"]
        XCTAssertTrue(create.waitForExistence(timeout: 15))
        XCTAssertTrue(create.wait(for: \.isHittable, toEqual: true, timeout: 10))
        tour("picker")
        create.tap()
        let words = photos.descendants(matching: .any)["share-words"].firstMatch
        XCTAssertTrue(words.waitForExistence(timeout: 10))
        XCTAssertTrue(photos.staticTexts["Sends when you open Zeros."].exists)
        XCTAssertEqual(photos.buttons["share-options"].value as? String, "Docs")
        let send = photos.buttons["share-send"]
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        tour("new-session")
        words.tap()
        let prompt = "Review " + String(UUID().uuidString.prefix(8))
        words.typeText(prompt)
        checkShareLayout(in: photos, writingToChat: false)
        tour("words")
        send.tap()
        XCTAssertTrue(send.waitForNonExistence(timeout: 10))
        XCTAssertEqual(photos.state, .runningForeground)
        tour("returned-to-photos")

        app.activate()
        let starts = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'starting-'"))
        XCTAssertTrue(starts.firstMatch.waitForExistence(timeout: 20))
        XCTAssertEqual(starts.count, 1)
        XCTAssertEqual(home.value as? String, "Keep at home")
        let id = starts.firstMatch.identifier
        tour("reopened")
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons[id].waitForExistence(timeout: 20))
        XCTAssertEqual(starts.count, 1)
        app.buttons[id].tap()
        let card = app.buttons["pending-card"]
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        XCTAssertTrue(card.label.contains(prompt))
        tour("restored")

        // Let the real uploader and sender continue on the same private cache.
        app.terminate()
        app.launchArguments = ["-fixture-account", "-fixture-share", "-fixture-new-transfer"]
        app.launch()
        let receipt = app.staticTexts["new-session-transfer"]
        XCTAssertTrue(receipt.waitForExistence(timeout: 45))
        let delivered = receipt.label.split(separator: " ")
        XCTAssertEqual(delivered.count, 1)
        XCTAssertNotNil(UUID(uuidString: String(delivered.first ?? "")))
        XCTAssertTrue(app.buttons[id].waitForNonExistence(timeout: 15))
        XCTAssertEqual(home.value as? String, "Keep at home")
        tour("delivered")
    }
}
