import XCTest

extension XCUIElement {
    /// Whether a person finds it on the screen. A test also finds what the app hides from VoiceOver, such as Home behind
    /// Search or behind an open menu; no tap reaches that.
    @MainActor var isShown: Bool { exists && isHittable }
}

extension XCUIApplication {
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
