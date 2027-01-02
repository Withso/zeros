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

    @MainActor func testFilm1Home() {
        let app = begin(["-fixture-lists", "-fixture-slow-refresh"])
        _ = app.buttons["New Workspace"].waitForExistence(timeout: 12)
        pause(3)
        drag("pull to refresh", app, from: CGVector(dx: 0.5, dy: 0.35), to: CGVector(dx: 0.5, dy: 0.7))
        pause(3)
        move("organization menu opens", app.buttons["Organization"].firstMatch)
        move("another organization", app.buttons["Empty organization"].firstMatch, rest: 4)
        move("organization menu opens again", app.buttons["Organization"].firstMatch)
        move("back to the first", app.buttons["Example organization"].firstMatch, rest: 4)
        move("view menu opens", app.buttons["View options"].firstMatch)
        mark("view menu closes"); app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.8)).tap(); pause(1.5)
        move("search opens", app.buttons["menu-search"].firstMatch, rest: 2)
        let field = app.searchFields.firstMatch
        if field.waitForExistence(timeout: 3) {
            mark("search field"); field.tap(); pause(1.5)
            mark("typing in search"); field.typeText("i"); pause(2)
        }
        end()
    }

    @MainActor func testFilm2OpenAndSend() {
        let app = begin([])
        let row = app.buttons["workspace-" + Self.own]
        _ = row.waitForExistence(timeout: 15)
        pause(2)
        move("workspace opens", row, rest: 3)
        choose("Planning session", app)
        mark("another chat chosen"); pause(2.5)
        move("field opens", app.buttons["composer-field"].firstMatch, rest: 2)
        let text = app.textViews["composer-text"].firstMatch
        mark("typing"); text.typeText("Run the parity tests and tell me what fails"); pause(1)
        move("send", app.buttons["composer-send"].firstMatch, rest: 5)
        mark("keyboard closes"); app.swipeDown(); pause(2.5)
        move("field opens while working", app.buttons["composer-field"].firstMatch, rest: 2)
        mark("typing the second"); text.typeText("Then open a PR"); pause(1)
        move("send the second", app.buttons["composer-send"].firstMatch, rest: 4)
        mark("keyboard closes again"); app.swipeDown(); pause(2.5)
        move("queue opens", app.buttons["queue-card"].firstMatch, rest: 2)
        move("queue folds", app.buttons["queue-card"].firstMatch, rest: 2)
        move("stop", app.buttons["stop"].firstMatch, rest: 5)
        mark("back to Home"); app.navigationBars.buttons.firstMatch.tap(); pause(3)
        end()
    }

    @MainActor func testFilm3Cards() {
        for name in ["asks-52", "asks-62", "asks-50", "asks-58"] {
            let app = begin(["-session-sample", name])
            _ = app.buttons["More"].firstMatch.waitForExistence(timeout: 15)
            pause(2.5)
            move(name + " field opens, card folds", app.buttons["composer-field"].firstMatch, rest: 2.5)
            move(name + " answer, card unfolds", app.buttons["ask-answer"].firstMatch, wait: 2, rest: 2.5)
            if name == "asks-62" { move("first allowed", app.buttons["ask-allow"].firstMatch, wait: 2, rest: 3) }
            move(name + " answered", app.buttons[name == "asks-58" ? "plan-approve" : "ask-allow"].firstMatch, wait: 2, rest: 3)
            app.terminate()
        }
        end()
    }

    @MainActor func testFilm4Sheets() {
        var app = begin(["-session-sample", "steps-32"])
        _ = app.buttons["More"].firstMatch.waitForExistence(timeout: 15)
        pause(2)
        move("steps open", app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Edited 2 files'")).firstMatch, rest: 2)
        drag("steps pulled large", app, from: CGVector(dx: 0.5, dy: 0.52), to: CGVector(dx: 0.5, dy: 0.15), slow: false)
        drag("steps pulled away", app, from: CGVector(dx: 0.5, dy: 0.1), to: CGVector(dx: 0.5, dy: 0.95), slow: false)
        move("more menu", app.buttons["More"].firstMatch)
        move("details", app.buttons["Details"].firstMatch)
        move("tools open", app.buttons["Tools"].firstMatch, rest: 4)
        move("tools close", app.navigationBars.buttons["Close"].firstMatch, rest: 2)
        app.terminate()
        app = begin(["-session-sample", "pull-failed"])
        _ = app.buttons["More"].firstMatch.waitForExistence(timeout: 15)
        pause(2)
        move("pill opens the popup", app.buttons["session-pull-request"].firstMatch, wait: 12, rest: 2.5)
        move("files", app.buttons["status-files"].firstMatch, wait: 3, rest: 2.5)
        mark("back"); app.navigationBars.buttons.element(boundBy: 0).tap(); pause(2)
        drag("popup pulled away", app, from: CGVector(dx: 0.5, dy: 0.5), to: CGVector(dx: 0.5, dy: 0.98), slow: false)
        move("title menu", app.buttons["session-title"].firstMatch, rest: 2)
        mark("title menu closes"); app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.8)).tap(); pause(2)
        end()
    }

    @MainActor func testFilm5NewSession() {
        let app = begin(["-fixture-slow-create"])
        move("New session opens", app.buttons["New Workspace"].firstMatch, wait: 15, rest: 2.5)
        move("projects open", app.buttons["repository-chip"].firstMatch, rest: 2)
        move("project chosen", app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'repo-'")).firstMatch, rest: 2)
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        move("field", field, rest: 2)
        mark("typing"); field.typeText("Run the parity tests again and fix what fails"); pause(1)
        move("options", app.buttons["session-options"].firstMatch, rest: 2)
        move("start from", app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Start from'")).firstMatch, rest: 2.5)
        move("pull requests", app.buttons["Pull requests"].firstMatch, rest: 2.5)
        move("start from closes", app.navigationBars.buttons["Close"].firstMatch, rest: 2)
        move("send", app.buttons["create-workspace"].firstMatch, rest: 12)
        end()
    }
}
