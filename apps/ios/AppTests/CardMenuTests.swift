import SwiftUI
import Testing
@testable import Zeros

@MainActor struct CardMenuTests {
    /// A row without a check once had no room for it: choosing something moved the words of both rows.
    @Test(arguments: [false, true]) func aRowKeepsTheChecksColumn(withIcon: Bool) {
        func width(checked: Bool, checks: Bool = true) -> CGFloat {
            let row = MenuRow(title: Text(verbatim: "Created"), lead: withIcon ? .icon("lucide-calendar-plus") : nil,
                              checked: checked) { _ in }
            return UIHostingController(rootView: row.menuChecks(checks).fixedSize()).sizeThatFits(in: CGSize(width: 1000, height: 1000)).width
        }
        #expect(width(checked: false) == width(checked: true))
        #expect(width(checked: false) > width(checked: false, checks: false))
    }
}
