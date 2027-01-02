import SwiftUI
import Testing
@testable import Zeros

/// A probe, never merged: which space keeps a file's mark on the line of its name.
@MainActor struct ChipProbeTests {
    private nonisolated final class Seen: @unchecked Sendable { var lines: [String] = [] }

    private nonisolated struct Reader: TextRenderer {
        let seen: Seen
        func draw(layout: Text.Layout, in context: inout GraphicsContext) {
            seen.lines = layout.map { line in
                let chip = line.filter { $0[SessionChip.self] != nil }.map(\.typographicBounds.rect)
                let left = chip.map(\.minX).min(), right = chip.map(\.maxX).max()
                let own = line.typographicBounds.rect
                let letters = line.reduce(0) { $0 + $1.count }
                return "[y\(Int(own.minY)) \(Int(own.minX))-\(Int(own.maxX)) n\(letters) chip \(left.map { String(Int($0)) } ?? "-")..\(right.map { String(Int($0)) } ?? "-")]"
            }
            for line in layout { context.draw(line) }
        }
    }

    private func room(_ kind: String, _ width: CGFloat, _ unit: CGFloat) -> AttributedString {
        let count = max(1, Int(width / 5))
        func spaces(_ letter: String, share: CGFloat, mono: Bool) -> AttributedString {
            var made = AttributedString(String(repeating: letter, count: count))
            let size = width * unit / CGFloat(count) / share
            made.font = mono ? Font.custom("GeistMono-Regular", fixedSize: size) : Font.system(size: size)
            return made
        }
        switch kind {
        case "nbsp+joiner": return spaces("\u{A0}", share: 0.6, mono: true) + AttributedString("\u{2060}")
        case "joined-each": return spaces("\u{A0}\u{2060}", share: 0.6, mono: true)
        case "figure": return spaces("\u{2007}", share: 0.6, mono: false)
        case "narrow": return spaces("\u{202F}", share: 0.6, mono: true)
        case "braille": return spaces("\u{2800}", share: 0.6, mono: false)
        case "hangul": return spaces("\u{3164}", share: 1, mono: false)
        case "kern":
            var made = AttributedString("\u{2060}")
            made.kern = width * unit
            return made
        case "kern-nbsp":
            var made = AttributedString("\u{A0}")
            made.font = Font.system(size: 1)
            made.kern = width * unit
            return made
        default: return spaces("\u{A0}", share: 0.6, mono: true)
        }
    }

    private func lines(_ kind: String, before: String, name: String, unit: CGFloat, width: CGFloat) -> String {
        var words = AttributedString(name)
        words.font = Font.system(size: 14 * unit)
        let chip = room(kind, 25, unit) + words + room(kind, 8, unit)
        let text = Text(before) + Text(chip).customAttribute(SessionChip(id: 1, file: name)) + Text(" and the rest of it")
        let seen = Seen()
        let renderer = ImageRenderer(content: text.font(.system(size: 17 * unit)).textRenderer(Reader(seen: seen))
            .fixedSize(horizontal: false, vertical: true).frame(width: width, alignment: .leading))
        _ = renderer.cgImage
        return seen.lines.joined(separator: " ")
    }

    @Test(arguments: ["nbsp", "nbsp+joiner", "joined-each", "figure", "narrow", "braille", "hangul", "kern", "kern-nbsp"])
    func probe(_ kind: String) {
        let small = lines(kind, before: "Please change the loader in the ", name: "ActivityLead.swift", unit: 1, width: 370)
        let alone = lines(kind, before: "", name: "ActivityLead.swift", unit: 53.0 / 17, width: 370)
        let long = lines(kind, before: "See ", name: "AVeryLongNameOfAFileThatIsWiderThanTheScreenOfAnIPhone.swift", unit: 1, width: 370)
        Issue.record("PROBE \(kind) | wraps \(small) | largest \(alone) | long \(long)")
    }
}
