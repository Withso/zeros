import XCTest

/// The steps that the tests of the cards share, on the real screen and in the lab.
class SessionAsksCase: SessionCase {
    @MainActor func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor func words(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
    }

    @MainActor func option(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == 'ask-option' AND label BEGINSWITH %@", text)).firstMatch
    }

    @MainActor func row(_ app: XCUIApplication, _ text: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'queued-' AND label == %@", text)).firstMatch
    }

    @MainActor func closeDockKeyboard(_ app: XCUIApplication) {
        let tip = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Speed up your typing")).firstMatch
        if tip.exists { press(app.buttons["Continue"].firstMatch) }
        if app.showsKeyboard || app.textViews["composer-text"].exists {
            // The middle of the screen can be covered by the error or its actions.
            let chat = element(app, "session-timeline")
            XCTAssertTrue(chat.waitForExistence(timeout: 5))
            let top = max(chat.frame.minY, app.navigationBars.firstMatch.frame.maxY)
            let start = chat.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: chat.frame.width / 2, dy: top - chat.frame.minY + 32))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 85)))
        }
        XCTAssertTrue(eventually { !app.showsKeyboard && !tip.exists })
        XCTAssertTrue(app.buttons["composer-field"].waitForExistence(timeout: 5))
        let field = element(app, "composer")
        XCTAssertTrue(eventually { field.exists && app.frame.maxY - field.frame.maxY < 60 })
        waitUntilStill(field)
    }

    @MainActor func press(_ element: XCUIElement, line: UInt = #line) {
        guard element.waitForExistence(timeout: 5), (eventually { element.isHittable && element.isEnabled }) else {
            let why = element.exists ? "\(element.frame), in reach \(element.isHittable), on \(element.isEnabled)" : "it isn't there"
            let screen = XCTAttachment(string: XCUIApplication().debugDescription)
            screen.name = "what-stood-there"
            add(screen)
            return XCTFail("Can't be tapped: \(element), \(why)", line: line)
        }
        element.tap()
    }

    @MainActor func hold(_ element: XCUIElement, line: UInt = #line) {
        guard element.waitForExistence(timeout: 5), (eventually { element.isHittable }) else {
            return XCTFail("Can't be held: \(element)", line: line)
        }
        element.press(forDuration: 1)
    }

    @MainActor func goes(_ app: XCUIApplication, _ identifier: String, within seconds: TimeInterval = 5,
                         line: UInt = #line) {
        XCTAssertTrue(element(app, identifier).waitForNonExistence(timeout: seconds), "\(identifier) stays", line: line)
    }

    /// Types once the field has the keyboard; a busy simulator can drop the first tap.
    @MainActor func type(_ text: String, into field: XCUIElement, line: UInt = #line) {
        func hasFocus() -> Bool { field.value(forKey: "hasKeyboardFocus") as? Bool == true }
        for _ in 0..<2 where !hasFocus() {
            press(field, line: line)
            _ = eventually { hasFocus() }
        }
        guard hasFocus() else { return XCTFail("The field doesn't take the keyboard", line: line) }
        field.typeText(text)
    }

    @MainActor func eventually(_ seconds: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while !condition() {
            guard Date() < end else { return false }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return true
    }

    // MARK: Accessibility

    /// Apple's audit, in the passes that `LaunchTests` found to be steady. Only what two rounds find fails the test: a slow
    /// simulator can still be moving in the first one. `card`: only it and what stands under it; the chat over it is
    /// checked by the chat's own tests.
    @MainActor func audit(_ app: XCUIApplication, from card: XCUIElement? = nil) throws {
        let first = try findings(app, below: card?.frame.minY ?? 0)
        guard !first.isEmpty else { return }
        RunLoop.current.run(until: Date().addingTimeInterval(2))
        for finding in try findings(app, below: card?.frame.minY ?? 0).intersection(first).sorted() { XCTFail("Audit: " + finding) }
    }

    @MainActor private func findings(_ app: XCUIApplication, below top: CGFloat) throws -> Set<String> {
        let bar = app.navigationBars.firstMatch.frame.maxY
        // The model's name stops growing where the field's row of buttons is full.
        let model = app.buttons["model-menu"].firstMatch, row = model.exists ? model.frame.insetBy(dx: -2, dy: -2) : .null
        var found: Set<String> = []
        let passes: [XCUIAccessibilityAuditType] = [.all.subtracting([.dynamicType, .contrast]), .contrast, .dynamicType]
        for types in passes {
            try app.performAccessibilityAudit(for: types) { issue in
                let isFull = issue.auditType == .dynamicType && issue.element.map { row.contains($0.frame) } == true
                if !isFull, !Self.isApples(issue, bar: bar), issue.element.map({ $0.frame.maxY > top }) ?? true {
                    let element = issue.element
                    let name = element.map { "'\($0.identifier)' '\($0.label)'" } ?? issue.detailedDescription
                    found.insert("\(issue.compactDescription) on \(name)")
                }
                return true
            }
        }
        return found
    }

    /// What isn't ours, or no fault: the reasons stand at `LaunchTests.auditNamingIssues`.
    @MainActor private static func isApples(_ issue: XCUIAccessibilityAuditIssue, bar: CGFloat) -> Bool {
        if issue.auditType == .sufficientElementDescription {
            // The keyboard's own cells and buttons.
            return ["TUIPredictionViewCell", "UIAlternativeCandidatesButton", "UIScriptSwitcherButton"]
                .contains { issue.detailedDescription.contains($0) }
        }
        guard let element = issue.element else { return false }
        switch issue.auditType {
        case .dynamicType: return element.frame.minY < bar
        // The bar's fade reaches a little below it. Words that lie under a card can't be read, and needn't be.
        case .contrast:
            return element.frame.minY < bar + 32 || !element.isEnabled || !element.isHittable || issue.readsWellOnGlass
        default: return false
        }
    }
}
