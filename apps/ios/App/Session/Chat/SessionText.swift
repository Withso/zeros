import SwiftUI

/// Words of the agent. Code and files in them stand on small chips, which wrap with the text because they are text: their
/// room is a space that doesn't break, and their ground is drawn behind the words where they were laid out.
struct SessionText: View {
    /// A size and its line, as in the frames.
    struct Style {
        var size: CGFloat = 17
        var line: CGFloat = 24
        var weight = Font.Weight.regular
        var scalesLike = Font.TextStyle.body

        static let body = Style()
        static let title = Style(size: 20, line: 26, weight: .semibold, scalesLike: .title3)
        static let subtitle = Style(line: 23, weight: .semibold)
        static let cell = Style(size: 15, line: 20, scalesLike: .subheadline)
        static let columnTitle = Style(size: 14, line: 20, weight: .semibold, scalesLike: .subheadline)
    }

    let text: AttributedString
    let style: Style
    let color: Color
    let isWriting: Bool
    /// Not 1: Apple rounds what it scales to a pixel.
    @ScaledMetric private var hundred: CGFloat

    init(_ text: AttributedString, style: Style = .body, color: Color = ZerosColor.ink, isWriting: Bool = false) {
        self.text = text
        self.style = style
        self.color = color
        self.isWriting = isWriting
        _hundred = ScaledMetric(wrappedValue: 100, relativeTo: style.scalesLike)
    }

    var body: some View {
        let unit = hundred / 100
        // Apple's own line is 1.19 of the size. The rest of the frames' line goes between the lines and around the text.
        let gap = (style.line - style.size * 1.194) * unit
        let words = SessionTextRuns(text: text, size: style.size * unit, weight: style.weight, color: color)
        words.made
            .foregroundStyle(color)
            .lineSpacing(gap)
            .contentTransition(.identity)
            .modifier(SessionWritingFade(isWriting: isWriting, count: text.characters.count, unit: words.chipUnit))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, gap / 2)
    }
}

/// The words as Apple's `Text`, with its fonts and chips.
private struct SessionTextRuns {
    let text: AttributedString
    let size: CGFloat
    let weight: Font.Weight
    let color: Color

    /// What the chips' measures, drawn for text of 17 points, are multiplied by.
    var chipUnit: CGFloat { size / 17 }

    var made: Text {
        var pieces: [Text] = []
        var words = AttributedString()
        func flush() {
            guard !words.characters.isEmpty else { return }
            pieces.append(Text(words))
            words = AttributedString()
        }
        for (link, range) in text.runs[\.link] {
            if let link, let file = SessionFileReference(url: link) {
                flush()
                pieces.append(chip(String(text[range].characters), file: file.path, link: link, id: pieces.count))
                continue
            }
            for (intent, range) in text[range].runs[\.inlinePresentationIntent] {
                if intent?.contains(.code) == true, link == nil {
                    flush()
                    pieces.append(chip(String(text[range].characters), file: nil, link: nil, id: pieces.count))
                } else {
                    words.append(plain(AttributedString(text[range]), intent ?? [], link))
                }
            }
        }
        flush()
        return Self.joined(pieces)
    }

    private func plain(_ words: AttributedString, _ intent: InlinePresentationIntent, _ link: URL?) -> AttributedString {
        var words = words
        // The frames' bold is semibold; Apple's own reading of the intent would be heavier.
        words.inlinePresentationIntent = nil
        let font = intent.contains(.code) ? Font.custom("GeistMono-Regular", fixedSize: 15 * chipUnit)
            : Font.system(size: size, weight: intent.contains(.stronglyEmphasized) ? .semibold : weight)
        words.font = intent.contains(.emphasized) ? font.italic() : font
        if intent.contains(.strikethrough) { words[AttributeScopes.SwiftUIAttributes.StrikethroughStyleAttribute.self] = .single }
        if link != nil { words.foregroundColor = Color("accent-text") }
        return words
    }

    private func chip(_ name: String, file: String?, link: URL?, id: Int) -> Text {
        // Room at the left: 5 points in code; 5, the file's mark of 14 and 6 before a file's name.
        var chip = Self.room(file == nil ? 5 : 25, unit: chipUnit)
        var words = AttributedString(name.replacingOccurrences(of: "\n", with: " "))
        words.font = file == nil ? Font.custom("GeistMono-Regular", fixedSize: 15 * chipUnit) : Font.system(size: 14 * chipUnit)
        chip.append(words)
        chip.append(Self.room(file == nil ? 5 : 8, unit: chipUnit))
        chip.foregroundColor = color
        chip.link = link
        return Text(chip).customAttribute(SessionChip(id: id, file: file))
    }

    /// Spaces that don't break. One of Geist Mono is 0.6 of its size wide, and several small ones don't make the line higher.
    /// The narrow one: before a name longer than its line the usual one stays alone on a line of its own, without the name.
    private static func room(_ width: CGFloat, unit: CGFloat) -> AttributedString {
        let count = max(1, Int(width / 5))
        var room = AttributedString(String(repeating: "\u{202F}", count: count))
        room.font = Font.custom("GeistMono-Regular", fixedSize: width * unit / CGFloat(count) / 0.6)
        return room
    }

    private static func joined(_ pieces: [Text]) -> Text {
        guard pieces.count != 1 else { return pieces[0] }
        var whole = LocalizedStringKey.StringInterpolation(literalCapacity: 0, interpolationCount: pieces.count)
        for piece in pieces { whole.appendInterpolation(piece) }
        return Text(LocalizedStringKey(stringInterpolation: whole))
    }
}
