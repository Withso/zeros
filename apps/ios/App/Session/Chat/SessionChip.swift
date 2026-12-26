import SwiftUI

/// Marks the words of a chip inside a text, so that its ground can be drawn where the words are.
nonisolated struct SessionChip: TextAttribute, Equatable {
    /// Its place among the pieces of the text.
    let id: Int
    /// The file it names; nil is code.
    let file: String?
}

nonisolated enum SessionChips {
    /// The part of a chip that stands on one line. A long path can go on in the next.
    private struct Part {
        let chip: SessionChip
        let left: CGFloat
        var right: CGFloat
        let baseline: CGFloat
        /// How many letters of the line stand before its end.
        var end: Int
    }

    private static func parts(of line: Text.Layout.Line) -> [Part] {
        var parts: [Part] = []
        var letters = 0
        for run in line {
            letters += run.count
            guard let chip = run[SessionChip.self] else { continue }
            let bounds = run.typographicBounds
            if let last = parts.last, last.chip == chip {
                parts[parts.count - 1].right = max(last.right, bounds.origin.x + bounds.width)
                parts[parts.count - 1].end = letters
            } else {
                parts.append(Part(chip: chip, left: bounds.origin.x, right: bounds.origin.x + bounds.width,
                                  baseline: bounds.origin.y, end: letters))
            }
        }
        return parts
    }

    static func draw(_ layout: Text.Layout, unit: CGFloat, in context: GraphicsContext) {
        var last: Int?
        for line in layout { draw(line, after: &last, unit: unit, in: context) { _ in 1 } }
    }

    /// `last`: the chip drawn before, whose mark isn't drawn again on a new line. `opacity` is asked with how many letters
    /// of the line stand before a chip's end.
    static func draw(_ line: Text.Layout.Line, after last: inout Int?, unit: CGFloat, in context: GraphicsContext,
                     opacity: (Int) -> Double) {
        for part in parts(of: line) {
            let isFile = part.chip.file != nil, isStart = last != part.chip.id
            // A name that doesn't fit beside other words begins in the next line, and only its room stays behind.
            let room: CGFloat = isFile ? (isStart ? 25 : 8) : 5
            guard part.right - part.left > (room + 1) * unit else {
                last = part.chip.id
                continue
            }
            var context = context
            context.opacity *= opacity(part.end)
            let top = (isFile ? 17 : 16) * unit, height = (isFile ? 24 : 21) * unit
            let ground = CGRect(x: part.left, y: part.baseline - top, width: part.right - part.left, height: height)
            let shape = Path(roundedRect: ground, cornerRadius: (isFile ? 7 : 5) * unit, style: .continuous)
            context.fill(shape, with: .color(Color("bg2")))
            if let file = part.chip.file {
                let edge = Path(roundedRect: ground.insetBy(dx: 0.25, dy: 0.25), cornerRadius: 7 * unit, style: .continuous)
                context.stroke(edge, with: .color(Color("border3")), lineWidth: 0.5)
                if isStart { drawMark(of: file, in: ground, unit: unit, context) }
            }
            last = part.chip.id
        }
    }

    private static func drawMark(of file: String, in ground: CGRect, unit: CGFloat, _ context: GraphicsContext) {
        let side = 14 * unit
        let square = CGRect(x: ground.minX + 5 * unit, y: ground.midY - side / 2, width: side, height: side)
        let color = SessionFileMark.color(file)
        context.fill(Path(roundedRect: square, cornerRadius: 4 * unit, style: .continuous), with: .color(color.opacity(0.133)))
        let letter = Text(verbatim: SessionFileMark.letter(file)).font(.system(size: 9 * unit, weight: .bold)).foregroundStyle(color)
        context.draw(letter, at: CGPoint(x: square.midX, y: square.midY))
    }
}

/// The small coloured mark of a file, by its ending.
nonisolated enum SessionFileMark {
    private static func ending(_ name: String) -> String {
        let parts = name.split(separator: "/").last?.split(separator: ".") ?? []
        return parts.count > 1 ? parts[parts.count - 1].lowercased() : ""
    }

    static func letter(_ name: String) -> String {
        switch ending(name) {
        case "": "·"
        case "json", "jsonc", "json5": "{}"
        case "css", "scss", "less": "#"
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "svg", "ico", "avif", "bmp": "▧"
        case let ending: ending.prefix(1).uppercased()
        }
    }

    static func color(_ name: String) -> Color {
        switch ending(name) {
        case "swift", "rs", "zip": Color("orange-text")
        case "ts", "tsx", "html", "py", "go": Color("accent-text")
        case "json", "jsonc", "json5", "js", "jsx", "mjs", "cjs": Color("yellow-text")
        case "css", "scss", "less", "kt", "kts", "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "svg", "ico", "avif", "bmp":
            Color("violet-text")
        case "yml", "yaml", "rb": Color("red-text")
        case "sh", "bash", "zsh", "vue": Color("green-text")
        default: Color("fg2")
        }
    }
}
