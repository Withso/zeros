import XCTest

/// The chat itself: how it loads and where it stands, your messages, and the answers with their menus and details.
final class SessionTimelineTests: SessionCase {
    @MainActor private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any)[id].firstMatch
    }

    @MainActor private func text(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    @MainActor private func wait(_ element: XCUIElement, _ message: String, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 10), message, line: line)
    }

    /// Home lists the workspace, which opens on the chat you were in.
    @MainActor private func openFromHome(_ app: XCUIApplication, line: UInt = #line) {
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'iOS native redesign'")).firstMatch
        wait(row, "Home doesn’t list the workspace", line: line)
        row.tap()
    }

    /// The menu that Apple opens when you hold something.
    @MainActor private func hold(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.2)).press(forDuration: 1)
    }

    // MARK: How it loads

    @MainActor func testTheSavedChatShowsAtOnceWhileTheNewsAreRead() {
        let app = launch("saved-3")
        wait(element(app, "answer"), "The chat didn’t show")
        app.navigationBars.buttons.firstMatch.tap()
        openFromHome(app)
        wait(element(app, "news-loader"), "Nothing says that the news are read")
        XCTAssertTrue(element(app, "answer").exists, "The saved chat didn’t show")
        shoot(app, "session-03-saved")
    }

    @MainActor func testAFirstReadShowsRestingLines() {
        let app = launch("loading-2")
        wait(element(app, "session-skeleton"), "The first read shows nothing")
        shoot(app, "session-02-loading")
    }

    /// These samples fail every read, including the one requested by the button.
    @MainActor private func retry(_ app: XCUIApplication, line: String, shot: String) {
        let button = app.buttons["Try again"]
        wait(button, "The chat has no retry button")
        XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertTrue(app.frame.contains(button.frame))
        XCTAssertEqual(button.label, "Try again")
        shoot(app, shot, settled: button)
        button.tap()
        let reason = app.staticTexts[line]
        wait(reason, "Retry lost the reason the chat is unavailable")
        XCTAssertEqual(reason.label, line)
        XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    @MainActor func testAChatThatDidntLoadTriesAgain() {
        let app = launch("failed-4")
        wait(app.staticTexts["Couldn’t load this chat"], "The failure has no words")
        retry(app, line: "Couldn’t load this chat", shot: "session-04-failed")
    }

    @MainActor func testOfflineWithoutASavedChat() {
        let app = launch("offline-5")
        wait(app.staticTexts["You’re offline"], "Being offline has no words")
        XCTAssertFalse(app.descendants(matching: .any)["session-notice"].exists, "Offline is said twice")
        retry(app, line: "You’re offline", shot: "session-05-offline")
        XCTAssertFalse(app.descendants(matching: .any)["session-notice"].exists, "Offline is said twice after retry")
    }

    @MainActor func testADeletedChatLeadsHome() {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account", "-session-sample", "gone-6"]
        app.launchForTest()
        wait(app.staticTexts["This chat is no longer available"], "A deleted chat has no words")
        shoot(app, "session-06-gone")
        app.buttons["Back to Home"].tap()
        XCTAssertTrue(app.staticTexts["This chat is no longer available"].waitForNonExistence(timeout: 5))
    }

    @MainActor func testANewChatIsEmpty() {
        let app = launch("new-7")
        XCTAssertFalse(element(app, "session-skeleton").waitForExistence(timeout: 2), "Nothing is loading")
        XCTAssertFalse(element(app, "session-timeline").exists)
        XCTAssertEqual(app.buttons["session-title"].firstMatch.label, "New chat")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "A new chat waits for your words")
        shoot(app, "session-07-new")
    }

    // MARK: Where it stands

    @MainActor func testTheTopSaysWhenTheChatBegan() {
        let app = launch("start-8")
        wait(element(app, "session-timeline"), "The chat didn’t show")
        let start = element(app, "chat-start")
        for _ in 0..<6 where !start.exists || !start.isHittable { app.swipeDown(velocity: .fast) }
        XCTAssertTrue(start.exists, "The top doesn’t say when the chat began")
        shoot(app, "session-08-start", settled: start)
    }

    @MainActor func testEarlierMessagesComeWhileYouScrollUpAndNothingJumps() {
        let app = launch("long-9")
        wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
        for _ in 0..<3 { app.swipeDown(velocity: .fast) }
        XCTAssertFalse(text(app, "Row 250 now").isHittable)
        let read = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'now uses the same view as Home'")).allElementsBoundByIndex
            .first { $0.isHittable }
        guard let read else { return XCTFail("No message is in sight") }
        let label = read.label, place = read.frame.minY
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        XCTAssertEqual(text(app, label).frame.minY, place, accuracy: 1, "What you read moved by itself")
    }

    @MainActor func testTheMarkMovesAtTheTopWhileEarlierMessagesLoad() {
        let app = launch("earlier-9")
        wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
        let loader = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Loading earlier messages'")).firstMatch
        // Behind the glass of the title it can be touched already, but not seen.
        let title = app.navigationBars.firstMatch.frame.maxY
        for _ in 0..<60 where !(loader.exists && loader.frame.minY >= title) { app.swipeDown(velocity: .fast) }
        XCTAssertGreaterThanOrEqual(loader.frame.minY, title, "Nothing says that earlier messages are on their way")
        shoot(app, "session-09-earlier", settled: loader)
    }

    @MainActor func testEarlierMessagesThatDontComeSaySo() {
        let app = launch("earlier-failed-10")
        wait(element(app, "session-timeline"), "The chat didn’t show")
        let words = text(app, "Couldn’t load more")
        for _ in 0..<60 {
            // The line stays only for a few seconds, and asking again would take it away.
            if words.exists { break }
            app.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(words.waitForExistence(timeout: 5), "Nothing says that it failed")
        XCTAssertTrue(app.buttons["Try again"].exists)
        shoot(app, "session-10-earlier-failed", settled: words)
    }

    @MainActor func testOneButtonBringsYouBackToTheEnd() {
        let app = launch("reading-11")
        let end = text(app, "start with the row on Home"), jump = app.buttons["jump-latest"]
        wait(end, "The chat didn’t open at its end")
        XCTAssertFalse(jump.exists, "At the end there is nothing to go back to")
        app.swipeDown()
        wait(jump, "Nothing brings you back")
        XCTAssertEqual(jump.frame.width, 44, accuracy: 1)
        shoot(app, "session-11-reading", settled: jump)
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5), "The button stayed")
        XCTAssertTrue(end.isHittable, "The chat isn’t at its end")
    }

    /// What stands at the end goes up with the message field, and comes down again with it.
    @MainActor func testTheEndStaysInSightAboveTheKeyboard() {
        for sample in ["finished", "reading-11"] {
            let app = launch(sample)
            let field = element(app, "composer")
            guard let end = lastAnswer(app) else { return XCTFail("\(sample) didn’t open at its end") }
            app.buttons["composer-field"].tap()
            wait(app.keyboards.firstMatch, "The field has no keyboard")
            staysAbove(end, field, "\(sample), the keyboard")
            XCTAssertFalse(app.buttons["jump-latest"].exists, "\(sample): the end is in sight above the keyboard")
        }
    }

    @MainActor func testTheEndStaysInSightAboveThePhotos() {
        for sample in ["finished", "reading-11"] {
            let app = launch(sample)
            let field = element(app, "composer")
            guard let end = lastAnswer(app) else { return XCTFail("\(sample) didn’t open at its end") }
            waitUntilStill(end)
            let place = end.frame.minY
            app.buttons["composer-field"].tap()
            wait(app.keyboards.firstMatch, "The field has no keyboard")
            for _ in 1...2 {
                openPhotos(app)
                staysAbove(end, field, "\(sample), the photos")
                app.buttons["photos-close"].tap()
                XCTAssertTrue(app.buttons["photos-close"].waitForNonExistence(timeout: 5), "The photos stayed")
                staysAbove(end, field, "\(sample), closed again")
                XCTAssertTrue(app.buttons["jump-latest"].waitForNonExistence(timeout: 3), "\(sample): the arrow stayed at the end")
            }
            XCTAssertFalse(app.showsKeyboard)
            XCTAssertEqual(end.frame.minY, place, accuracy: 17, "\(sample) stayed up")
        }
    }

    /// The buttons under the last answer, once the chat shows them.
    @MainActor private func lastAnswer(_ app: XCUIApplication) -> XCUIElement? {
        let copies = app.buttons.matching(identifier: "copy-answer")
        guard copies.firstMatch.waitForExistence(timeout: 10) else { return nil }
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if let last = copies.allElementsBoundByIndex.last, last.isHittable { return last }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        return nil
    }

    /// `isShown`: there is room for it below the title.
    @MainActor private func staysAbove(_ end: XCUIElement, _ field: XCUIElement, _ what: String, isShown: Bool = true,
                                       line: UInt = #line) {
        let deadline = Date().addingTimeInterval(4)
        while Date() < deadline, end.frame.maxY > field.frame.minY || (isShown && !end.isHittable) {
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTAssertLessThanOrEqual(end.frame.maxY, field.frame.minY, "\(what): the end is behind the field", line: line)
        if isShown { XCTAssertTrue(end.isHittable, "\(what): the end is out of sight", line: line) }
    }

    /// A field with sixteen lines leaves the chat hardly any room, and none of its lines stands cut at the field's edge.
    @MainActor func testTheEndGoesAboveAFieldAsTallAsTheScreen() {
        let app = launch("tall-11")
        let field = element(app, "composer")
        guard let end = lastAnswer(app) else { return XCTFail("The chat didn’t open at its end") }
        app.buttons["composer-field"].tap()
        wait(app.keyboards.firstMatch, "The field has no keyboard")
        staysAbove(end, field, "The tall field", isShown: false)
        shoot(app, "session-11-tall-field", settled: field)
        openPhotos(app)
        app.buttons["photos-close"].tap()
        XCTAssertTrue(app.buttons["photos-close"].waitForNonExistence(timeout: 5), "The photos stayed")
        staysAbove(end, field, "Closed again")
        XCTAssertFalse(app.buttons["jump-latest"].exists, "The chat stands at its end")
    }

    @MainActor private func openPhotos(_ app: XCUIApplication) {
        app.buttons["composer-add"].tap()
        let photos = app.buttons.matching(NSPredicate(format: "label == 'Photos'")).firstMatch
        wait(photos, "The menu has no photos")
        photos.tap()
        wait(app.buttons["photos-close"], "The photos didn’t open")
    }

    /// The card of what waits comes while the keyboard is open, and grows with the Stop.
    @MainActor func testTheEndStaysInSightAboveTheQueueAndItsStop() {
        let app = launch("stop-11")
        let last = text(app, "in Search still uses the old"), card = element(app, "queue-card")
        wait(last, "The chat didn’t open at its end")
        app.buttons["composer-field"].tap()
        wait(app.keyboards.firstMatch, "The field has no keyboard")
        app.typeText("then the title")
        app.buttons["composer-send"].tap()
        wait(card, "What you sent doesn’t wait")
        staysAbove(last, card, "The queue")
        app.buttons["stop"].firstMatch.tap()
        let stopped = element(app, "stop-line")
        wait(stopped, "The chat doesn’t say that you stopped it")
        staysAbove(stopped, card, "The Stop")
        shoot(app, "session-11-stopped-above-the-queue", settled: card)
        XCTAssertFalse(app.buttons["jump-latest"].exists)
    }

    /// Wherever you read, what you send yourself is what you see next.
    @MainActor func testYourOwnMessageBringsTheChatToItsEnd() {
        let app = launch("reading-11")
        wait(text(app, "start with the row on Home"), "The chat didn’t show")
        app.swipeDown()
        wait(app.buttons["jump-latest"], "The chat didn’t leave its end")
        app.buttons["composer-field"].tap()
        wait(app.keyboards.firstMatch, "The field has no keyboard")
        app.typeText("go on with the title")
        app.buttons["composer-send"].tap()
        let mine = text(app, "go on with the title")
        wait(mine, "What you sent isn’t there")
        staysAbove(mine, element(app, "composer"), "Your message")
        for button in ["new-activity", "jump-latest"] { XCTAssertFalse(app.buttons[button].exists, "\(button) stands over your message") }
    }

    @MainActor func testTheChatSaysThatSomethingIsNewAndDoesntPullYouDown() {
        let app = launch("activity-12")
        wait(text(app, "start with the row on Home"), "The chat didn’t show")
        app.swipeDown()
        wait(app.buttons["jump-latest"], "The chat didn’t leave its end")
        // Coming back to the app reads the news.
        XCUIDevice.shared.press(.home)
        app.activate()
        let news = app.buttons["jump-latest"]
        expectation(for: NSPredicate(format: "value == %@", "New messages"), evaluatedWith: news)
        waitForExpectations(timeout: 10)
        XCTAssertEqual(news.label, "Latest message")
        XCTAssertEqual(news.frame.height, 44, accuracy: 1)
        XCTAssertFalse(app.buttons["new-activity"].exists)
        XCTAssertFalse(app.staticTexts["New activity"].exists)
        XCTAssertFalse(text(app, "Home is done").isHittable, "The chat pulled you down")
        shoot(app, "session-12-activity", settled: news)
        news.tap()
        XCTAssertTrue(news.waitForNonExistence(timeout: 5))
        XCTAssertTrue(text(app, "Home is done").isHittable)
    }

    @MainActor func testTheChatOpensAgainWhereYouLeftIt() {
        let app = launch("reading-11")
        wait(text(app, "start with the row on Home"), "The chat didn’t show")
        // Two places, so that a row's middle is at the top at least once.
        for up in [0.35, 0.12] {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4 + up)),
                       withVelocity: .slow, thenHoldForDuration: 0.3)
            wait(app.buttons["jump-latest"], "The chat didn’t leave its end")
            let read = app.staticTexts.allElementsBoundByIndex.first {
                $0.label.count > 25 && $0.frame.minY > 250 && $0.isHittable
            }
            guard let read else { return XCTFail("No words are in sight") }
            let words = String(read.label.prefix(25)), place = read.frame.minY
            app.navigationBars.buttons.firstMatch.tap()
            openFromHome(app)
            wait(app.buttons["jump-latest"], "The chat opened at its end, not where you left it")
            let again = text(app, words), deadline = Date().addingTimeInterval(3)
            while Date() < deadline, abs(again.frame.minY - place) > 2 { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
            XCTAssertEqual(again.frame.minY, place, accuracy: 2, "\(words): it stands somewhere else than you left it")
        }
    }

    /// The rows of a long chat have only guessed heights when it opens. Going by them, the chat once looked for its place
    /// without an end, and the app froze.
    @MainActor func testALongChatOpensAgainWhereYouLeftIt() {
        let app = launch("long-9")
        wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
        for round in 1...6 {
            guard let (words, place) = leaveAndReturn(app, round.isMultiple(of: 2) ? .fast : .slow, "Round \(round)") else { return }
            guard round == 6 else { continue }
            // Nor does it move when the message field opens before you scrolled.
            app.buttons["composer-field"].tap()
            wait(app.keyboards.firstMatch, "The field has no keyboard")
            for _ in 1...5 {
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
                XCTAssertEqual(words.frame.minY, place, accuracy: 2, "The keyboard moved it")
            }
        }
    }

    /// The first times after the app started its rows are laid out most slowly, and the chat once opened at its end.
    @MainActor func testALongChatOpensAgainWhereYouLeftItRightAfterTheAppStarted() {
        for start in 1...3 {
            let app = launch("long-9")
            wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
            for round in 1...2 {
                guard leaveAndReturn(app, XCUIGestureVelocity(2400), "Start \(start), round \(round)") != nil else { return }
            }
        }
    }

    /// Bringing the chat to its place once counted as a scroll that stopped at its end, so the next time it opened there.
    @MainActor func testALongChatYouOnlyLookedAtKeepsItsPlace() {
        let app = launch("long-9")
        wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
        guard let (read, place) = leaveAndReturn(app, .fast, "The first time") else { return }
        let words = String(read.label.prefix(25))
        for round in 1...3 { _ = comesBack(app, words, place, "Only looked at, round \(round)") }
    }

    /// A long chat once showed none of its rows after a short pull had closed the message field, and again when the field
    /// opened. Asking for its rows brings them back, so only the picture is looked at, and touches go by place.
    @MainActor func testALongChatShowsItsRowsAfterAPullClosedTheField() {
        let app = launch("long-9")
        wait(text(app, "Row 250 now"), "The chat didn’t open at its end")
        for opened in ["at its end", "where you left it"] {
            if opened == "where you left it" {
                guard leaveAndReturn(app, .fast, "Before the pull") != nil else { return }
                app.buttons["jump-latest"].tap()
                RunLoop.current.run(until: Date().addingTimeInterval(1.5))
            }
            for round in 1...2 {
                touch(app, 150, 815).tap()
                RunLoop.current.run(until: Date().addingTimeInterval(1.5))
                XCTAssertTrue(showsWords(), "\(opened), round \(round): the chat is empty above the keyboard")
                touch(app, 200, 200).press(forDuration: 0.02, thenDragTo: touch(app, 200, 260), withVelocity: 120, thenHoldForDuration: 0.4)
                RunLoop.current.run(until: Date().addingTimeInterval(1.5))
                XCTAssertTrue(showsWords(), "\(opened), round \(round): the chat is empty after the pull")
            }
        }
    }

    @MainActor private func touch(_ app: XCUIApplication, _ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    /// Whether something light, its words, stands between the title and an open keyboard.
    @MainActor private func showsWords() -> Bool {
        let picture = XCUIScreen.main.screenshot().image
        let part = CGRect(x: 16, y: 125, width: picture.size.width - 32, height: 270)
        guard let screen = picture.cgImage?.cropping(to: part.applying(CGAffineTransform(scaleX: picture.scale, y: picture.scale)))
        else { return false }
        var greys = [UInt8](repeating: 0, count: screen.width * screen.height)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: screen.width, height: screen.height, bitsPerComponent: 8, bytesPerRow: screen.width,
                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(screen, in: CGRect(x: 0, y: 0, width: screen.width, height: screen.height))
        }
        return greys.count { $0 > 110 } * 500 > greys.count
    }

    /// Scrolls up, leaves the chat, opens it again, and looks whether its words stand where they were. Returns the words it
    /// looked at, and where they stood.
    @MainActor private func leaveAndReturn(_ app: XCUIApplication, _ velocity: XCUIGestureVelocity,
                                           _ round: String) -> (XCUIElement, CGFloat)? {
        app.swipeDown(velocity: velocity)
        wait(app.buttons["jump-latest"], "\(round): the chat didn’t leave its end")
        // Long enough for a fast scroll to stop.
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        let read = app.staticTexts.allElementsBoundByIndex.first {
            $0.label.count > 25 && $0.frame.minY > 250 && $0.isHittable
        }
        guard let read else {
            XCTFail("\(round): no words are in sight")
            return nil
        }
        let place = read.frame.minY
        return (comesBack(app, String(read.label.prefix(25)), place, round), place)
    }

    /// Leaves the chat, opens it again, and looks whether its words stand at `place`.
    @MainActor private func comesBack(_ app: XCUIApplication, _ words: String, _ place: CGFloat, _ round: String) -> XCUIElement {
        app.navigationBars.buttons.firstMatch.tap()
        let start = Date()
        openFromHome(app)
        let again = text(app, words)
        XCTAssertTrue(again.waitForExistence(timeout: 5), "\(round): \(words) isn’t there")
        XCTAssertLessThan(Date().timeIntervalSince(start), 15, "\(round): opening it took too long")
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, abs(again.frame.minY - place) > 2 { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertEqual(again.frame.minY, place, accuracy: 2, "\(round), \(words): it stands somewhere else than you left it")
        // The bar over the chat can take its room later, and the chat once went up by as much.
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        XCTAssertEqual(again.frame.minY, place, accuracy: 2, "\(round), \(words): it didn’t stay where you left it")
        return again
    }

    @MainActor func testTheLargestText() {
        let app = launch("large-14", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        wait(element(app, "message"), "The chat didn’t show")
        let bubble = element(app, "message-text")
        XCTAssertLessThanOrEqual(bubble.frame.maxX, app.frame.maxX - 20)
        shoot(app, "session-14-largest")
    }

    // MARK: Your messages

    @MainActor func testALongMessageFoldsAndOpensInPlace() {
        let app = launch("folded-19")
        let fold = app.buttons["message-fold"]
        wait(fold, "A long message isn’t folded")
        shoot(app, "session-19-folded", settled: fold)
        let folded = fold.frame.minY
        XCTAssertEqual(fold.label, "Show more")
        fold.tap()
        XCTAssertTrue(app.buttons["Show less"].waitForExistence(timeout: 5))
        shoot(app, "session-19-unfolded", settled: fold)
        XCTAssertGreaterThan(fold.frame.minY, folded + 40, "The rest of the message didn’t come")
    }

    @MainActor func testATeammatesMessageHasTheirName() {
        let app = launch("teammate-23")
        wait(element(app, "message-sender"), "Nobody is named")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "message-sender").count, 1, "Yours has no name")
        shoot(app, "session-23-teammate")
    }

    @MainActor func testHoldingYourMessageOpensItsMenu() {
        let app = launch("answer-24")
        let message = element(app, "message-text")
        wait(message, "The chat didn’t show")
        hold(message)
        wait(app.buttons["Edit and send again"], "A sent message can’t be changed")
        for name in ["Copy", "Select text", "Share…"] { XCTAssertTrue(app.buttons[name].exists, "\(name) is missing") }
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Sent '")).firstMatch.exists)
        shoot(app, "session-25-message-menu")
    }

    // MARK: Answers

    @MainActor func testASentMessageIsChangedAndTheChatStartsAgainFromThere() {
        let app = launch("change-27")
        let message = text(app, "how does the run stream loader")
        wait(message, "The chat didn’t show")
        message.press(forDuration: 1)
        wait(app.buttons["Edit and send again"], "The menu didn’t open")
        app.buttons["Edit and send again"].tap()
        wait(app.staticTexts["Editing your message"], "The field doesn’t say what you change")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.typeText(XCUIKeyboardKey.delete.rawValue + " and on Android?")
        let files = app.switches["files-back"]
        XCTAssertEqual(files.value as? String, "1", "The files go back unless you say no")
        XCTAssertEqual(app.buttons["composer-send"].label, "Send", "A sent message leaves again, it isn’t saved")
        XCTAssertTrue(app.buttons["composer-dictate"].exists)
        shoot(app, "session-27-changing", settled: files)
        files.tap()
        XCTAssertEqual(files.value as? String, "0")
        app.buttons["composer-send"].tap()
        wait(text(app, "work on iOS and on Android?"), "The changed message isn’t in the chat")
        XCTAssertTrue(text(app, "Run stream on iOS").waitForNonExistence(timeout: 5), "What followed the message is still there")
        XCTAssertFalse(app.staticTexts["Editing your message"].exists)
        shoot(app, "session-27-sent-again")
    }

    @MainActor func testAnAnswerIsCopiedAndItsButtonsAreLargeEnough() {
        let app = launch("answer-24")
        let copy = app.buttons["copy-answer"], share = app.buttons["share-answer"]
        wait(copy, "The answer can’t be copied")
        for button in [copy, share] {
            XCTAssertGreaterThanOrEqual(button.frame.width, 43.9)
            XCTAssertGreaterThanOrEqual(button.frame.height, 43.9)
        }
        copy.tap()
        XCTAssertTrue(app.buttons["Copied"].waitForExistence(timeout: 2), "Nothing says that it was copied")
        XCTAssertTrue(app.buttons["Copy answer"].waitForExistence(timeout: 5), "The tick stayed")
    }

    @MainActor private func answerMenu() -> XCUIApplication {
        let app = launch("answer-24")
        let words = text(app, "already draws it")
        wait(words, "The answer didn’t show")
        hold(words)
        wait(app.buttons["Side chat from here"], "The answer has no menu")
        return app
    }

    @MainActor func testHoldingAnAnswerOpensItsMenu() {
        let app = answerMenu()
        for name in ["Copy", "Select text", "Share…", "Details"] { XCTAssertTrue(app.buttons[name].exists, "\(name) is missing") }
        shoot(app, "session-24-answer-menu")
    }

    @MainActor func testAnAnswersTextIsSelected() {
        let app = answerMenu()
        app.buttons["Select text"].tap()
        let text = app.textViews["select-text"]
        wait(text, "The plain text didn’t open")
        XCTAssertTrue((text.value as? String)?.contains("a new row starts every 95 ms") == true)
        // The words are one element, so the test looks for a line below the title.
        let title = app.staticTexts["Select text"].firstMatch.frame
        let copy = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Copy' AND identifier != 'copy-answer'")).firstMatch
        for below in [95.0, 125, 65] where !copy.exists {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 180, dy: title.midY + below)).press(forDuration: 1)
            if copy.waitForExistence(timeout: 3) { break }
        }
        XCTAssertTrue(copy.exists, "Holding a word selects nothing")
        shoot(app, "session-26-select-text", settled: copy)
    }

    @MainActor func testAnAnswersDetails() {
        let app = answerMenu()
        app.buttons["Details"].tap()
        wait(text(app, "Worked for"), "The details didn’t open")
        for words in ["Opus 5.6, High", "41,000", "$0.09"] { XCTAssertTrue(text(app, words).exists, "\(words) is missing") }
        shoot(app, "session-28-details", settled: text(app, "Worked for"))
    }

    @MainActor func testASideChatOpensEmpty() {
        let app = answerMenu()
        app.buttons["Side chat from here"].tap()
        XCTAssertTrue(element(app, "answer").waitForNonExistence(timeout: 5), "The first chat is still there")
        let field = app.textViews["workspace-draft"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "")
        XCTAssertTrue(app.buttons["new-chat-context-remove"].exists)
        app.buttons["close-new-chat"].tap()
        XCTAssertTrue(element(app, "answer").waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["More"].firstMatch.waitForExistence(timeout: 5))
    }

    // MARK: While the agent works, and what changed about it

    @MainActor func testTheAgentThinks() {
        let app = launch("thinking-29")
        wait(element(app, "message"), "The chat didn’t show")
        XCTAssertFalse(app.buttons["copy-answer"].exists)
        shoot(app, "session-29-thinking")
    }

    @MainActor func testGroupsAndInBetweenMessages() {
        let app = launch("groups-30")
        wait(text(app, "Both use one view now"), "What the agent said in between isn’t there")
        XCTAssertFalse(app.buttons["copy-answer"].exists, "Only an answer has buttons")
        shoot(app, "session-30-groups")
    }

    @MainActor func testTheAnswerIsBeingWritten() {
        let app = launch("writing-31")
        wait(text(app, "The tests pass on both sizes"), "The words don’t show")
        XCTAssertFalse(app.buttons["copy-answer"].exists, "It isn’t finished yet")
        shoot(app, "session-31-writing")
    }

    @MainActor func testMakingRoomIsOneLine() {
        let app = launch("compacting-43")
        wait(text(app, "Compacting the chat…"), "Nothing says that room is made")
        XCTAssertTrue(text(app, "Context compacted").exists)
        shoot(app, "session-43-compacting")
    }

    @MainActor func testSwitchesStandAsThinLines() {
        let app = launch("switched-44")
        wait(text(app, "Full access, Sonnet 5.6"), "The two changes should share a line")
        XCTAssertTrue(text(app, "Switched to Plan").exists)
        XCTAssertFalse(text(app, "Switched to Full access").exists)
        shoot(app, "session-44-switched")
    }

    @MainActor func testAMessageOfANewerVersionSaysSo() {
        let app = launch("unknown-146")
        wait(text(app, "Update Zeros to see this message"), "A message this version doesn’t know has no line")
        XCTAssertTrue(text(app, "I can change them if you like").exists, "The rest of the chat is missing")
        shoot(app, "session-146-unknown")
    }
}
