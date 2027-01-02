import XCTest

/// The names a person gives can be long. Every screen keeps its form with them: nothing shrinks, and nothing touches its
/// neighbour.
final class LongNamesTests: SessionCase {
    private static let names = ["-fixture-long-names"]

    @MainActor private func home() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-fixture-account"] + Self.names
        app.launchEnvironment["OPENING_CACHE"] = UUID().uuidString
        app.launchForTest()
        return app
    }

    /// The organization's three lines stay clear of the lines between the rows.
    @MainActor func testALongOrganizationInSettings() {
        let app = home()
        XCTAssertTrue(app.buttons["Organization"].waitForExistence(timeout: 10))
        app.buttons["Organization"].tap()
        app.buttons["Settings"].tap()
        let organization = app.buttons["settings-organization"]
        XCTAssertTrue(organization.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(organization.frame.height, 80, "Three lines and their distance from the lines between the rows")
        shoot(app, "settings-long-organization", settled: organization)
    }

    /// A project's long name ends in dots. It is as large there as a short one.
    @MainActor func testALongProjectInANewSession() throws {
        let app = home()
        let start = app.buttons["New Workspace"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let chip = app.buttons["repository-chip"], options = app.buttons["session-options"]
        XCTAssertTrue(chip.waitForExistence(timeout: 5))
        let short = try inkHeight(app, chip)
        chip.tap()
        let project = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'repo-international'")).firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        project.tap()
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        shoot(app, "new-long-project", settled: options)
        XCTAssertGreaterThan(try inkHeight(app, options), short * 0.9, "The name shrank")
    }

    @MainActor func testALongRepositoryInTheWorkspaceDetails() {
        let app = launch("workspace-details", Self.names)
        app.buttons["More"].firstMatch.tap()
        openDetailsMenu(app)
        app.buttons["Workspace details"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Workspace"].firstMatch.waitForExistence(timeout: 5))
        let repository = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'design-system-documentation'"))
            .matching(NSPredicate(format: "label BEGINSWITH 'Repository'")).firstMatch
        XCTAssertTrue(repository.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(repository.frame.height, 80, "Three lines and their distance from the next row")
        shoot(app, "details-long-repository", settled: repository)
    }

    /// The agent and a model with a long name stand below each other, not side by side.
    @MainActor func testALongModelAtTheStartOfAChat() {
        let app = launch("dashboard-154", Self.names)
        let start = app.descendants(matching: .any)["chat-start"].firstMatch
        for _ in 0..<4 where !(start.exists && start.isHittable) { app.swipeDown() }
        XCTAssertTrue(start.label.contains("much longer than usual"), start.label)
        XCTAssertGreaterThan(start.frame.height, 85, "The day, the agent and the two lines of the model")
        shoot(app, "session-154-long-model", settled: start)
    }

    /// How high the words of a button are, without the mark before them.
    @MainActor private func inkHeight(_ app: XCUIApplication, _ button: XCUIElement) throws -> CGFloat {
        let screen = try XCTUnwrap(app.screenshot().image.cgImage)
        let scale = CGFloat(screen.width) / app.frame.width
        let words = button.frame.insetBy(dx: 0, dy: 2).divided(atDistance: 36, from: .minXEdge).remainder
        let part = CGRect(x: words.minX * scale, y: words.minY * scale, width: words.width * scale, height: words.height * scale)
        let picture = try XCTUnwrap(screen.cropping(to: part.integral))
        let width = picture.width, height = picture.height
        var greys = [UInt8](repeating: 0, count: width * height)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                      space: CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!, bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        let inked = (0..<height).filter { row in greys[row * width..<(row + 1) * width].contains { $0 > 90 } }
        return CGFloat((inked.last ?? 0) - (inked.first ?? 0)) / scale
    }
}
