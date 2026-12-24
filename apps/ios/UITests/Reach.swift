import XCTest

extension XCUIElement {
    /// Whether a person finds it on the screen. iOS 27 also lists to tests what the app hides from VoiceOver, such as Home
    /// behind Search or behind an open menu; no tap reaches that.
    @MainActor var isShown: Bool {
        if #available(iOS 27, *) { exists && isHittable } else { exists }
    }
}

extension XCUIApplication {
    /// The button with this identifier that a person finds on the screen, where iOS 27 lists the hidden one too.
    @MainActor func shownButton(_ identifier: String) -> XCUIElement {
        let matches = buttons.matching(identifier: identifier)
        return matches.allElementsBoundByIndex.first { $0.isShown } ?? matches.firstMatch
    }
}
