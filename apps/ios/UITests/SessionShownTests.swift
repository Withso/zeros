import XCTest

/// What an agent shows with Zeros' own tools: a chart or a page stands in its answer (case 154).
final class SessionShownTests: SessionCase {
    @MainActor private func chart(_ app: XCUIApplication, _ words: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier == 'session-chart' AND label BEGINSWITH %@", words)).firstMatch
    }

    @MainActor func testAChartStandsInTheAnswerAndOpensItsNumbers() {
        let app = launch("chart-154")
        let line = chart(app, "Start time. Chart, 1.9 s at 998, 0.8 s at 1007")
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        XCTAssertGreaterThan(line.frame.width, app.frame.width * 0.85)
        shoot(app, "session-154-chart", settled: line)
        line.tap()
        XCTAssertTrue(app.staticTexts["1.82"].waitForExistence(timeout: 5), "The numbers didn’t open")
        shoot(app, "session-154-chart-numbers")
    }

    @MainActor func testNumbersBarsAndATableTogether() {
        let app = launch("dashboard-154")
        let bars = chart(app, "Releases by week. Chart of iPhone, Android, and Mac")
        XCTAssertTrue(bars.waitForExistence(timeout: 10))
        shoot(app, "session-154-dashboard", settled: bars)
        app.swipeDown()
        shoot(app, "session-154-dashboard-top")
    }

    @MainActor func testSharesAndACloud() {
        let app = launch("shares-154")
        let cloud = chart(app, "Files and minutes. Chart")
        XCTAssertTrue(cloud.waitForExistence(timeout: 10))
        shoot(app, "session-154-shares", settled: cloud)
        app.swipeDown()
        XCTAssertTrue(chart(app, "Minutes by part. Chart, Tests 50%").exists)
        shoot(app, "session-154-shares-top")
    }

    @MainActor func testChartsAtTheLargestText() {
        let app = launch("chart-154", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let line = chart(app, "Start time")
        for _ in 0..<6 where !(line.exists && line.isHittable) { app.swipeDown() }
        XCTAssertLessThanOrEqual(line.frame.maxX, app.frame.maxX)
        shoot(app, "session-154-chart-largest", settled: line)
    }

    @MainActor func testAPageOpensAndRunsItsOwnCode() {
        let app = launch("page-154")
        let row = app.buttons["session-page"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        shoot(app, "session-154-page-row", settled: row)
        row.tap()
        // The first page after a start waits for WebKit's own processes, half a minute on a busy simulator. Until it is there
        // the loader stays on the dark sheet.
        let words = app.webViews.staticTexts["140 ms for each piece"], deadline = Date().addingTimeInterval(90)
        var lightest = 0.0
        repeat {
            for _ in 1...4 { lightest = max(lightest, lightness(app)) }
        } while !words.exists && Date() < deadline
        XCTAssertTrue(words.exists, "The page’s own code didn’t run")
        XCTAssertLessThan(lightest, 0.5, "The page was white before it was drawn")
        shoot(app, "session-154-page")
        // A page's own slider tells the test nothing about its places, so a finger pulls its knob.
        let slider = app.webViews.sliders.firstMatch
        slider.coordinate(withNormalizedOffset: CGVector(dx: 0.26, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        XCTAssertTrue(words.waitForNonExistence(timeout: 5), "The page’s slider did nothing")
    }

    /// How light the middle of the screen is, from 0 to 1.
    @MainActor private func lightness(_ app: XCUIApplication) -> Double {
        guard let screen = app.screenshot().image.cgImage else { return 0 }
        let size = CGSize(width: screen.width, height: screen.height)
        guard let middle = screen.cropping(to: CGRect(origin: .zero, size: size).insetBy(dx: size.width / 4, dy: size.height / 4))
        else { return 0 }
        var greys = [UInt8](repeating: 0, count: 16 * 16)
        greys.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 16,
                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)?
                .draw(middle, in: CGRect(x: 0, y: 0, width: 16, height: 16))
        }
        return Double(greys.reduce(0) { $0 + Int($1) }) / Double(greys.count) / 255
    }
}
