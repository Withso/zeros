import XCTest

extension XCUIElement {
    /// Whether a person finds it on the screen. A test also finds what the app hides from VoiceOver, such as Home behind
    /// Search or behind an open menu; no tap reaches that.
    @MainActor var isShown: Bool { exists && isHittable }
}

extension XCTestCase {
    @MainActor func dismissTypingTutorial(in app: XCUIApplication) {
        let tutorial = app.typingTutorial
        if tutorial.exists {
            app.buttons["Continue"].tap()
            XCTAssertTrue(tutorial.waitForNonExistence(timeout: 5))
        }
    }

    /// Waits until the element's frame holds still across two reads, up to 5 s.
    @MainActor func waitUntilStill(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        var last = element.frame
        for _ in 0..<20 {
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
            let now = element.frame
            if now == last { return }
            last = now
        }
        XCTFail("“\(element.identifier)” kept moving", file: file, line: line)
    }
}

extension XCUIApplication {
    @MainActor var typingTutorial: XCUIElement {
        staticTexts["Speed up your typing by sliding your finger across the letters to compose a word."]
    }

    @MainActor func launchForTest(realNoticeTiming: Bool = false) {
        // A failed test may have left notes off. The chat reads this default once, so the toggle still works across chats.
        let notes = "-session.inBetweenMessages"
        if !launchArguments.contains(notes) { launchArguments += [notes, "YES"] }
        // Waiting for idle and taking a screenshot can outlast even the six-second Undo button.
        launchEnvironment["UI_TEST_NOTICE_SECONDS"] = realNoticeTiming ? nil : "120"
        launch()
    }

    /// Whether the keyboard covers the bottom of the screen. Below the screen it is still listed.
    @MainActor var showsKeyboard: Bool {
        let keyboard = keyboards.firstMatch
        return keyboard.exists && keyboard.frame.minY < frame.maxY
    }

    /// The button with this identifier that a person finds on the screen, where a hidden one has it too.
    @MainActor func shownButton(_ identifier: String) -> XCUIElement {
        let matches = buttons.matching(identifier: identifier)
        return matches.allElementsBoundByIndex.first { $0.isShown } ?? matches.firstMatch
    }
}
