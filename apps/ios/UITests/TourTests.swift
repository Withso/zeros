import XCTest

/// Only on the tour's branch: walks the screens in one look (text size, device, direction, names) that the workflow
/// chooses, and keeps a picture of each. It fails on nothing; what can't be reached is written down.
final class TourTests: SessionCase {
    private let look = ProcessInfo.processInfo.environment
    private var unreached: [String] = []

    override func setUp() {
        continueAfterFailure = true
        executionTimeAllowance = 1_500
    }

    override func tearDown() {
        guard !unreached.isEmpty else { return }
        let note = XCTAttachment(string: unreached.joined(separator: "\n"))
        note.name = "unreached-" + name
        note.lifetime = .keepAlways
        add(note)
    }

    @MainActor private func start(_ arguments: [String], account: Bool = true) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = (account ? ["-fixture-account"] : []) + arguments + (look["TOUR_ARGS"] ?? "").split(separator: " ").map(String.init)
        app.launchEnvironment["TOUR_WORDS"] = look["TOUR_WORDS"] ?? ""
        app.launchForTest()
        if look["TOUR_LANDSCAPE"] == "1" { XCUIDevice.shared.orientation = .landscapeLeft }
        return app
    }

    @MainActor private func picture(_ app: XCUIApplication, _ name: String, after pause: Double = 1) {
        RunLoop.current.run(until: Date().addingTimeInterval(pause))
        // The app's own picture is cut in half in landscape.
        let shot = XCTAttachment(screenshot: look["TOUR_LANDSCAPE"] == "1" ? XCUIScreen.main.screenshot() : app.screenshot())
        shot.name = "t-" + (look["TOUR_NAME"] ?? "") + "-" + name
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// Taps what a person could tap, and writes down what they couldn't.
    @discardableResult
    @MainActor private func go(_ element: XCUIElement, _ what: String, wait: Double = 5) -> Bool {
        guard element.waitForExistence(timeout: wait) else { unreached.append(what + ": not there"); return false }
        for _ in 0..<5 where !element.isHittable { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        guard element.isHittable else { unreached.append(what + ": out of reach at \(element.frame)"); return false }
        element.tap()
        return true
    }

    @MainActor private func named(_ app: XCUIApplication, _ start: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", start)).firstMatch
    }

    /// The names are others in some looks, so any project will do.
    @MainActor private func project(_ app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'repo-'")).firstMatch
    }

    @MainActor private func sample(_ name: String, _ more: [String] = []) -> XCUIApplication {
        let app = start(["-session-sample", name] + more)
        if !app.buttons["More"].firstMatch.waitForExistence(timeout: 15) { unreached.append(name + ": the chat didn't open") }
        return app
    }

    @MainActor func test1Home() {
        let app = start(["-fixture-lists"])
        _ = app.buttons["New Workspace"].waitForExistence(timeout: 12)
        picture(app, "home-1")
        app.swipeUp(); picture(app, "home-2")
        app.swipeDown(); app.swipeDown()
        if go(app.buttons["Organization"].firstMatch, "organization menu") {
            picture(app, "home-organizations")
            if go(app.buttons["Settings"].firstMatch, "settings") {
                picture(app, "settings")
                app.swipeUp(); picture(app, "settings-2")
                app.swipeDown()
                if go(app.buttons["settings-account"].firstMatch, "account") { picture(app, "settings-account") }
            }
        }
        app.terminate()
        let menus = start(["-fixture-lists"])
        if go(menus.buttons["View options"].firstMatch, "view options", wait: 12) {
            picture(menus, "home-view")
            if go(menus.buttons["Filter"].firstMatch, "filter") { picture(menus, "home-filter") }
            menus.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.8)).tap()
        }
        menus.terminate()
        let search = start(["-fixture-lists"])
        if go(search.buttons["menu-search"].firstMatch, "search", wait: 12) {
            picture(search, "search-empty")
            let field = search.searchFields.firstMatch
            if field.waitForExistence(timeout: 3) { field.tap(); field.typeText("i"); picture(search, "search-results") }
        }
        search.terminate()
        for (argument, name) in [("-fixture-offline", "home-offline"), ("-fixture-unreachable", "home-unreachable"),
                                 ("-fixture-no-organization", "no-organization"), ("-fixture-access-removed", "access-removed")] {
            let app = start([argument])
            picture(app, name, after: 3)
            app.terminate()
        }
        let signIn = start(["-scripted-sign-in"], account: false)
        _ = signIn.buttons["continue"].waitForExistence(timeout: 10)
        picture(signIn, "sign-in", after: 2)
        signIn.terminate()
    }

    @MainActor func test2NewSession() {
        let app = start(["-fixture-new-attachments"])
        guard go(app.buttons["New Workspace"].firstMatch, "new session", wait: 15) else { return }
        let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
        _ = field.waitForExistence(timeout: 5)
        picture(app, "new-empty")
        if go(app.buttons["repository-chip"].firstMatch, "choose project") {
            picture(app, "new-projects")
            go(project(app), "the project", wait: 3)
        }
        field.tap()
        field.typeText("Make the empty state one short line, and check what happens on a small iPhone with large text")
        picture(app, "new-words")
        if go(app.buttons["add-attachment"].firstMatch, "add a file") {
            picture(app, "new-add")
            go(app.buttons["Photos"].firstMatch, "photos")
            picture(app, "new-photo")
        }
        if go(app.buttons["session-options"].firstMatch, "session options") {
            picture(app, "new-options")
            if go(named(app, "Start from"), "start from") {
                picture(app, "new-start-from", after: 2)
                if go(app.buttons["Pull requests"].firstMatch, "pull requests") { picture(app, "new-start-pulls") }
                go(app.navigationBars.buttons["Close"].firstMatch, "close start from")
            }
        }
        if go(app.buttons["session-options"].firstMatch, "session options again"), go(named(app, "Model"), "model") {
            picture(app, "new-models")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.1)).tap()
        }
        app.terminate()
        for (argument, name) in [("-fixture-slow-create", "creating"), ("-fixture-create-unreachable", "not-created")] {
            let app = start([argument])
            guard go(app.buttons["New Workspace"].firstMatch, "new session " + name, wait: 15) else { continue }
            let field = app.descendants(matching: .any)["workspace-draft"].firstMatch
            go(app.buttons["repository-chip"].firstMatch, "choose project " + name)
            go(project(app), "the project " + name)
            _ = field.waitForExistence(timeout: 5)
            field.tap()
            field.typeText("Run the parity tests again and fix what fails")
            go(app.buttons["create-workspace"].firstMatch, "send " + name)
            picture(app, "new-" + name, after: 3)
            if go(app.buttons["pending-card"].firstMatch, "waiting card " + name) { picture(app, "new-" + name + "-open") }
            app.terminate()
        }
    }

    @MainActor func test3Chats() {
        for name in ["finished", "text-15", "code-16", "table-17", "groups-30", "steps-32", "command-34", "change-33", "photos-20",
                     "file-22", "chart-154", "dashboard-154", "helpers-39", "teammate-23", "activity-12", "new-7", "long-name",
                     "words-4", "compacting-43", "start-8"] {
            let app = sample(name)
            picture(app, "chat-" + name, after: 1.5)
            if ["text-15", "code-16", "table-17", "dashboard-154", "steps-32"].contains(name) {
                app.swipeDown(); picture(app, "chat-" + name + "-up")
            }
            app.terminate()
        }
        let app = sample("finished")
        if go(app.buttons["composer-field"].firstMatch, "the field") {
            app.textViews["composer-text"].firstMatch.typeText("Also look at the bottom bar on small phones, please")
            picture(app, "field-words")
            if go(app.buttons["composer-add"].firstMatch, "plus") {
                picture(app, "field-plus")
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
            }
            if go(app.buttons["model-menu"].firstMatch, "model menu") { picture(app, "field-model") }
        }
        app.terminate()
        for (character, name) in [("/", "commands"), ("@", "files"), ("#", "pulls")] {
            let app = sample("list-52")
            if go(app.buttons["composer-field"].firstMatch, "the field for " + name, wait: 3) { }
            let text = app.textViews["composer-text"].firstMatch
            if text.waitForExistence(timeout: 3) { text.typeText(" " + character); picture(app, "list-" + name, after: 1.5) }
            app.terminate()
        }
    }

    @MainActor func test4Cards() {
        for name in ["asks-45", "asks-48", "asks-50", "asks-52", "asks-54", "asks-58", "asks-61", "asks-91", "asks-97", "asks-103",
                     "asks-116", "asks-117", "asks-120", "asks-126", "asks-128", "setup-running", "setup-failed", "background-both", "asleep-button",
                     "offline", "pull-ready", "pull-failed", "pull-conflicts"] {
            let app = sample(name)
            picture(app, "card-" + name, after: 2)
            if ["asks-45", "asks-52", "asks-58"].contains(name), go(app.buttons["composer-field"].firstMatch, "field at " + name) {
                picture(app, "card-" + name + "-writing")
            }
            if name == "asks-91" || name == "asks-97", go(app.buttons["queue-card"].firstMatch, "queue at " + name) { picture(app, "card-" + name + "-open") }
            app.terminate()
        }
    }

    @MainActor func test5Sheets() {
        for (name, pill) in [("pull-failed", "session-pull-request"), ("changes-list", "session-pull-request")] {
            let app = sample(name)
            if go(app.buttons[pill].firstMatch, "pill at " + name, wait: 12) {
                picture(app, "popup-" + name, after: 2)
                app.swipeUp(); picture(app, "popup-" + name + "-up")
                if go(app.buttons["status-checks"].firstMatch, "checks at " + name, wait: 2) {
                    picture(app, "popup-" + name + "-checks", after: 2)
                    app.navigationBars.buttons.element(boundBy: 0).tap()
                }
                if go(app.buttons["status-files"].firstMatch, "files at " + name, wait: 3) {
                    picture(app, "popup-" + name + "-files", after: 2)
                    if go(named(app, "apps/"), "a file at " + name, wait: 3) || go(app.cells.element(boundBy: 1), "a row at " + name, wait: 2) {
                        picture(app, "popup-" + name + "-file", after: 2)
                    }
                }
            }
            app.terminate()
        }
        let app = sample("chats")
        if go(app.buttons["session-title"].firstMatch, "title") {
            picture(app, "title-menu")
            if go(app.buttons["All chats"].firstMatch, "all chats") { picture(app, "all-chats", after: 1.5) }
        }
        app.terminate()
        let menu = sample("workspace-details")
        if go(menu.buttons["More"].firstMatch, "more") {
            picture(menu, "more-menu")
            if go(menu.buttons["Details"].firstMatch, "details menu") {
                picture(menu, "more-details")
                if go(menu.buttons["Workspace details"].firstMatch, "workspace details") { picture(menu, "details", after: 1.5) }
            }
        }
        menu.terminate()
        for (title, name) in [("Context and limits", "context"), ("Tools", "tools")] {
            let app = sample("finished")
            go(app.buttons["More"].firstMatch, "more for " + name)
            go(app.buttons["Details"].firstMatch, "details for " + name)
            if go(app.buttons[title].firstMatch, title) { picture(app, name, after: 2) }
            app.terminate()
        }
        for name in ["steps-32", "asks-58"] {
            let app = sample(name)
            let open = name == "asks-58" ? app.buttons["plan-open"].firstMatch : named(app, "Edited 2 files")
            if go(open, "open " + name, wait: 3) { picture(app, "sheet-" + name, after: 1.5) }
            app.terminate()
        }
    }
}
