import XCTest

/// Only on a branch that is never merged: each walk moves through a few screens with pauses between, writes down when
/// each move began, and fails at the end, because the workflow keeps the films of failed tests only.
final class FilmTests: SessionLaunchCase {
    private var began = Date()
    private var marks: [String] = []

    override func setUp() {
        continueAfterFailure = true
        executionTimeAllowance = 600
        began = Date()
    }

    private func pause(_ seconds: Double) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

    private func mark(_ what: String) { marks.append(String(format: "%.1f %@", Date().timeIntervalSince(began), what)) }

    /// One move: note it, do it, and leave the screen time to come to rest.
    @MainActor private func move(_ what: String, _ element: XCUIElement, wait: Double = 6, rest: Double = 1.5) {
        guard element.waitForExistence(timeout: wait) else { return mark("MISSING " + what) }
        mark(what)
        element.tap()
        pause(rest)
    }

    @MainActor private func drag(_ what: String, _ app: XCUIApplication, from: CGVector, to: CGVector, slow: Bool = true) {
        mark(what)
        app.coordinate(withNormalizedOffset: from).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: to),
                                                         withVelocity: slow ? .slow : .default, thenHoldForDuration: slow ? 0.4 : 0)
        pause(2)
    }

    private func end() {
        let note = XCTAttachment(string: marks.joined(separator: "\n"))
        note.name = "marks-" + name
        note.lifetime = .keepAlways
        add(note)
        XCTFail("FILM " + marks.joined(separator: " | "))
    }

    @MainActor private func begin(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + arguments
        mark("launch " + arguments.joined(separator: " "))
        app.launchForTest()
        return app
    }

    @MainActor func testFilmOpensAnOldChat() {
        for extra in [[], ["-film-slow-phone"]] as [[String]] {
            let app = begin(["-film-slow-open"] + extra)
            let row = app.buttons["workspace-" + Self.own]
            _ = row.waitForExistence(timeout: 15)
            pause(2)
            move("workspace opens", row, rest: 7)
            app.terminate()
        }
        end()
    }
}
