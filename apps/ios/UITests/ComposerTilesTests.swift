import XCTest

/// What stands above your words, on the samples of `ComposerTilesLab`.
final class ComposerTilesTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ sample: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-composer-lab", "tiles-" + sample]
        app.launchForTest()
        XCTAssertTrue(app.descendants(matching: .any)["tiles-events"].waitForExistence(timeout: 30))
        return app
    }

    @MainActor private func shoot(_ name: String) {
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "composer-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    @MainActor private func tiles(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "composer-tile")
    }

    @MainActor private func tile(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        tiles(app).matching(NSPredicate(format: "label == %@", name)).firstMatch
    }

    /// The tiles' names from left to right, as they stand.
    @MainActor private func names(_ app: XCUIApplication) -> [String] {
        tiles(app).allElementsBoundByIndex.sorted { $0.frame.minX < $1.frame.minX }.map(\.label)
    }

    @MainActor private func expect(_ tile: XCUIElement, _ width: CGFloat, _ height: CGFloat, line: UInt = #line) {
        XCTAssertEqual(tile.frame.width, width, accuracy: 0.5, line: line)
        XCTAssertEqual(tile.frame.height, height, accuracy: 0.5, line: line)
    }

    @MainActor private func value(_ tile: XCUIElement) -> String { tile.value as? String ?? "" }

    @MainActor private func events(_ app: XCUIApplication) -> [String] {
        app.descendants(matching: .any)["tiles-events"].label.split(separator: "\n").dropFirst().map(String.init)
    }

    @MainActor private func waitFor(_ what: String, seconds: Double = 10, _ happened: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !happened(), Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertTrue(happened(), what)
    }

    @MainActor func testPicturesAndFilesStandInOneRow() {
        var app = launch("34")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        expect(tile(app, "Screenshot"), 64, 64)
        shoot("34-one-picture")

        app = launch("35")
        XCTAssertTrue(tile(app, "Motion spec").waitForExistence(timeout: 10))
        XCTAssertEqual(names(app), ["Screenshot", "Photo 1", "Motion spec"])
        XCTAssertEqual(value(tile(app, "Motion spec")), "PDF, 2.1 MB")
        XCTAssertEqual(tile(app, "Photo 1").frame.minX - tile(app, "Screenshot").frame.maxX, 8, accuracy: 0.5)
        shoot("35-pictures-and-files")
    }

    @MainActor func testMoreThanFitScrollsSideways() {
        let app = launch("36")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        shoot("36-more-than-fit")
        let row = app.collectionViews["composer-tiles"]
        XCTAssertEqual(row.frame.height, 64, accuracy: 0.5)
        row.swipeLeft()
        let last = tile(app, "Photo 2")
        waitFor("the last tile comes into sight") { last.exists && last.frame.maxX <= row.frame.maxX }
        XCTAssertEqual(row.frame.maxX - last.frame.maxX, 12, accuracy: 1)
        shoot("36-at-the-end")
    }

    @MainActor func testHoldingAndDraggingChangesTheOrder() {
        let app = launch("36")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        let from = tile(app, "Screenshot").coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.7))
        let to = tile(app, "Photo 7").coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.7))
        // The menu has to stand before the finger moves, and a busy Mac takes most of a second for it.
        from.press(forDuration: 1.5, thenDragTo: to, withVelocity: 200, thenHoldForDuration: 1)
        waitFor("the tile stands somewhere else") { events(app).contains { $0.hasPrefix("move shot") } }
        waitFor("behind the ones it was dragged over") { names(app).prefix(3) == ["Photo 1", "Photo 7", "Screenshot"] }
        shoot("36-another-order")
    }

    @MainActor func testEveryKindSaysWhatItIs() {
        let app = launch("37")
        XCTAssertTrue(tile(app, "Motion spec").waitForExistence(timeout: 20))
        shoot("37-kinds-1")
        let row = app.collectionViews["composer-tiles"]
        var seen: [String: String] = [:]
        for step in 2...16 {
            for tile in tiles(app).allElementsBoundByIndex { seen[tile.label] = value(tile) }
            if seen.count == 10 { break }
            row.swipeLeft(velocity: 300)
            shoot("37-kinds-\(step)")
        }
        XCTAssertEqual(seen, [
            "Motion spec": "PDF, 2.1 MB", "spacing": "MD, 4 KB", "Timings": "X, 38 KB", "Loader": "MOV, 0:14, 18 MB",
            "Rows": "F, 6 MB", "rows": "{}, 12 KB", "Pasted text": "214 lines", "Bottom bar": "Chat",
            "“I would switch them too”": "Quote", "Maya: use the token here": "Line 42",
        ])
    }

    @MainActor func testAVideosMenuTakesPicturesOutOfIt() {
        let app = launch("38")
        let video = tile(app, "Loader")
        XCTAssertTrue(video.waitForExistence(timeout: 20))
        waitFor("its length") { value(video) == "0:14" }
        expect(video, 96, 64)
        shoot("38-video")
        hold(video)
        XCTAssertTrue(app.buttons["Use as pictures"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Open"].exists && app.buttons["Remove"].exists)
        shoot("38-menu")
        let pictures = app.buttons["Use as pictures"]
        pictures.tap()
        // The simulator can leave the menu open without delivering the tap.
        if !pictures.waitForNonExistence(timeout: 3), !events(app).contains(where: { $0.hasPrefix("pictures ") }) {
            pictures.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        waitFor("pictures and their times", seconds: 30) {
            events(app).contains {
                $0.hasPrefix("made Loader-frame-1.jpg Loader-frame-2.jpg") && $0.hasSuffix("Loader-timeline.txt")
            }
        }
        shoot("38-pictures")
    }

    @MainActor func testEachOneSaysHowFarItIs() {
        var app = launch("39")
        XCTAssertTrue(tile(app, "Motion spec").waitForExistence(timeout: 10))
        XCTAssertEqual(value(tile(app, "Photo 1")), "64%")
        XCTAssertEqual(value(tile(app, "Motion spec")), "PDF, 42%")
        shoot("39-uploading")
        app = launch("40")
        XCTAssertTrue(tile(app, "Loader on the Mac").waitForExistence(timeout: 10))
        XCTAssertEqual(value(tile(app, "Loader on the Mac")), "MOV, 96 of 312 MB")
        shoot("40-a-big-file")
        app = launch("10")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        XCTAssertEqual(value(tile(app, "Screenshot")), "64%")
        shoot("10-send-waits")
    }

    /// The viewer's own buttons are Apple's: their names are in the attached tree.
    @MainActor func testATapOpensApplesViewer() {
        let app = launch("41")
        let first = tile(app, "Screenshot")
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        tapLeft(first)
        waitFor("the viewer covers the tiles") { app.showsTheViewer }
        // The picture and the pen come a moment later. A swipe before that counts as a tap for Apple, and hides the ×.
        app.waitForTheViewersPicture()
        shoot("41-opened")
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "composer-41-tree"
        tree.lifetime = .keepAlways
        add(tree)
        app.swipeLeft()
        shoot("41-the-next-one")
        app.closeOfTheViewer()?.tap()
        waitFor("the × closes it") { !app.showsTheViewer && first.isShown }
        XCTAssertEqual(events(app), ["open shot"])
        shoot("41-closed")
        tapLeft(tile(app, "Photo 1"))
        waitFor("it opens a second time") { app.showsTheViewer }
        app.waitForTheViewersPicture()
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)).press(
            forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)))
        waitFor("swiping down closes it") { !app.showsTheViewer && first.isShown }
        XCTAssertEqual(events(app), ["open shot", "open photo1"])
    }

    @MainActor func testPastedTextOpensInTheViewer() {
        let app = launch("37")
        let row = app.collectionViews["composer-tiles"], text = tile(app, "Pasted text")
        XCTAssertTrue(tile(app, "Motion spec").waitForExistence(timeout: 20))
        for _ in 0..<8 where !(text.exists && text.frame.midX < row.frame.maxX - 60) { row.swipeLeft(velocity: 200) }
        tapLeft(text)
        waitFor("the viewer covers the tiles") { app.showsTheViewer }
        shoot("37-text-opened")
    }

    @MainActor func testTakingOneAway() {
        let app = launch("42")
        let photo = tile(app, "Photo 3")
        XCTAssertTrue(photo.waitForExistence(timeout: 10))
        shoot("42-two")
        app.buttons["Remove Screenshot"].tap()
        waitFor("only the other one stays") { names(app) == ["Photo 3"] }
        XCTAssertEqual(events(app), ["remove shot"])
        shoot("42-one-away")
        // A tap at the edge of the × is still the ×.
        photo.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.4)).tap()
        waitFor("the row is gone") { tiles(app).count == 0 }
        shoot("42-none")
    }

    /// A picture is small and its × is near everything: beside it and in the middle a tap opens.
    @MainActor func testOnlyTheCrossTakesAPictureAway() {
        let app = launch("41")
        let first = tile(app, "Screenshot"), cross = app.buttons["Remove Screenshot"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        for (times, place) in [CGVector(dx: 0.22, dy: 0.8), CGVector(dx: 0.5, dy: 0.5)].enumerated() {
            let finger = first.coordinate(withNormalizedOffset: place)
            XCTAssertFalse(cross.frame.contains(finger.screenPoint), "\(place) is on the ×, \(cross.frame)")
            finger.tap()
            waitFor("\(place) opens it") { app.showsTheViewer }
            app.waitForTheViewersPicture()
            app.closeOfTheViewer()?.tap()
            waitFor("the viewer has closed") { !app.showsTheViewer && first.isShown }
            XCTAssertEqual(events(app), Array(repeating: "open shot", count: times + 1))
            XCTAssertEqual(names(app), ["Screenshot", "Photo 1", "Photo 3"])
        }
        cross.tap()
        waitFor("only the first goes") { names(app) == ["Photo 1", "Photo 3"] }
        XCTAssertEqual(events(app).last, "remove shot")
    }

    @MainActor func testHoldingShowsWhatFits() {
        let app = launch("46")
        let photo = tile(app, "Screenshot")
        XCTAssertTrue(photo.waitForExistence(timeout: 10))
        hold(photo)
        XCTAssertTrue(app.buttons["Open"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Try again"].exists && app.buttons["Remove"].exists)
        XCTAssertFalse(app.buttons["Use as pictures"].exists)
        shoot("46-menu")
        app.buttons["Remove"].tap()
        waitFor("it is gone") { names(app) == ["Motion spec"] }
    }

    @MainActor func testWhatWentWrongIsOnTheTile() {
        for (sample, name, words, picture) in [
            ("44", "Screen recording", "MOV, Too large", "44-too-large"),
            ("47", "Motion spec", "PDF, Not found", "47-not-found"),
            ("48", "Screenshot", "Waits for connection", "48-offline"),
            ("49", "Screenshot", "Waits for the workspace", "49-asleep"),
            ("51", "Screen recording", "MOV, Too large", "51-the-faulty-one-stays"),
        ] {
            let app = launch(sample)
            XCTAssertTrue(tile(app, name).waitForExistence(timeout: 10))
            XCTAssertEqual(value(tile(app, name)), words)
            shoot(picture)
            tapLeft(tile(app, name))
            XCTAssertEqual(events(app), ["48", "49"].contains(sample) ? ["open shot"] : [], sample)
        }
    }

    @MainActor func testNotAllowedSaysWhy() {
        let app = launch("45")
        XCTAssertTrue(tile(app, "old-assets").waitForExistence(timeout: 10))
        shoot("45-not-allowed")
        tapLeft(tile(app, "old-assets"))
        let why = app.staticTexts["Archives, installers and programs can’t be sent."]
        XCTAssertTrue(why.waitForExistence(timeout: 5))
        XCTAssertLessThan(why.frame.width, 260, "a small bubble, not a sheet")
        shoot("45-why")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)).tap()
        waitFor("a tap beside it closes it") { !why.exists }
    }

    @MainActor func testTryingAgain() {
        let app = launch("46")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        XCTAssertEqual(value(tile(app, "Screenshot")), "Couldn’t upload")
        shoot("46-failed")
        app.buttons["composer-tile-again"].tap()
        waitFor("it goes up again, small") {
            value(tile(app, "Screenshot")) == "25%" && abs(tile(app, "Screenshot").frame.width - 64) < 0.5
        }
        XCTAssertEqual(events(app), ["retry shot"])
        shoot("46-again")
    }

    @MainActor func testOnlyThePictureAndManyPictures() {
        var app = launch("43")
        XCTAssertTrue(tile(app, "Screenshot").waitForExistence(timeout: 10))
        shoot("43-only-a-picture")
        app = launch("50")
        XCTAssertTrue(tile(app, "Photo 7").waitForExistence(timeout: 10))
        shoot("50-many")
    }

    /// A picture that flies needs its tile's place before the row has drawn it.
    @MainActor func testATilesPlaceIsKnownBeforeItIsThere() {
        let app = launch("add")
        for number in 0..<7 {
            app.buttons["tiles-add"].tap()
            let tile = tile(app, number == 0 ? "Screenshot" : "Photo \(number)")
            waitFor("tile \(number) has landed") { tile.exists && value(tile) == "64%" }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            let said = events(app).last?.split(separator: " ").compactMap { Double($0) } ?? []
            XCTAssertEqual(said.count, 4)
            let real = [tile.frame.minX, tile.frame.minY, tile.frame.width, tile.frame.height].map(Double.init)
            for (side, real) in zip(said, real) { XCTAssertEqual(side, real, accuracy: 1, "tile \(number)") }
        }
        shoot("36-added-one-by-one")
    }

    /// The left part of a tile is never its ×.
    @MainActor private func tapLeft(_ tile: XCUIElement) {
        tile.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.8)).withOffset(CGVector(dx: 14, dy: 0)).tap()
    }

    @MainActor private func hold(_ tile: XCUIElement) {
        tile.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.8)).withOffset(CGVector(dx: 14, dy: 0))
            .press(forDuration: 1.2)
    }
}

/// Apple's viewer in a test. On a busy Mac it is black for some seconds, and then shows the picture without its bars.
extension XCUIApplication {
    @MainActor func waitForTheViewersPicture() {
        _ = images.firstMatch.waitForExistence(timeout: 6)
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
    }

    /// Its view, or its ×. The bars go after a while or with a tap, and on a busy Mac it can open without them. The chat
    /// behind it has a bar too.
    @MainActor var showsTheViewer: Bool { otherElements["QLPreviewControllerView"].exists || cross.exists }

    @MainActor private var cross: XCUIElement { buttons["QLOverlayDoneButtonAccessibilityIdentifier"].firstMatch }

    /// Its ×, for which a tap brings the bars back.
    @MainActor func closeOfTheViewer() -> XCUIElement? {
        let close = cross
        for _ in 0..<6 {
            if close.waitForExistence(timeout: 2), close.isHittable { return close }
            coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        return nil
    }
}
