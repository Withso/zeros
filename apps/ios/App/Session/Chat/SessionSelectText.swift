import SwiftUI

/// "Select text" of a message: all of it as Apple's selectable text, with Apple's handles and menu.
struct SessionSelectText: View {
    let text: SessionPlainText
    /// Takes the words you marked along to your next message. Nil where you can't write.
    var add: ((String) -> Void)?

    var body: some View {
        SessionSheet(title: String(localized: "Select text"), detents: [.large]) {
            SessionSelectableText(text: text, add: add)
                // Its words run under the glass of the bar, as Apple's own text does.
                .ignoresSafeArea(edges: .bottom)
        }
    }
}

private struct SessionSelectableText: UIViewRepresentable {
    let text: SessionPlainText
    let add: ((String) -> Void)?
    @Environment(\.dynamicTypeSize) private var typeSize

    final class Shown: NSObject, UITextViewDelegate {
        var text: SessionPlainText?
        var size: DynamicTypeSize?
        var add: ((String) -> Void)?

        /// Apple's own menu, with "Add to chat" after Copy and what else it has.
        func textView(_ view: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            let words = view.attributedText.attributedSubstring(from: range).string
            guard let add, words.contains(where: { !$0.isWhitespace }) else { return nil }
            return UIMenu(children: suggestedActions + [UIAction(title: String(localized: "Add to chat")) { _ in add(words) }])
        }
    }

    func makeCoordinator() -> Shown { Shown() }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = .clear
        view.alwaysBounceVertical = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 22, bottom: 40, right: 22)
        view.textContainer.lineFragmentPadding = 0
        view.tintColor = UIColor(ZerosColor.ink)
        view.accessibilityIdentifier = "select-text"
        view.delegate = context.coordinator
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.add = add
        // Set only when it changes: setting it again would drop what is selected.
        guard context.coordinator.text != text || context.coordinator.size != typeSize else { return }
        context.coordinator.text = text
        context.coordinator.size = typeSize
        let whole = NSMutableAttributedString(string: "")
        for piece in Self.pieces(text) { whole.append(piece) }
        view.attributedText = whole
    }

    /// Each line with its end, ready to stand after another.
    private static func pieces(_ text: SessionPlainText) -> [NSAttributedString] {
        text.lines.indices.flatMap { index -> [NSAttributedString] in
            let next = text.lines.indices.contains(index + 1) ? text.lines[index + 1] : nil
            return pieces(text.lines[index], end: next == nil ? "" : "\n", gap: next?.follows == true ? 4 : 14)
        }
    }

    private static func pieces(_ line: SessionPlainText.Line, end: String, gap: CGFloat) -> [NSAttributedString] {
        let scale = UIFontMetrics(forTextStyle: .body), body = UIFont.preferredFont(forTextStyle: .body)
        switch line.style {
        case .body: return [piece(line.text + end, body, paragraph(gap: gap))]
        case .heading(let level):
            let font = scale.scaledFont(for: .systemFont(ofSize: level <= 2 ? 20 : 17, weight: .semibold))
            return [piece(line.text + end, font, paragraph(gap: gap))]
        case .item(let marker, let depth):
            let lead = scale.scaledValue(for: 18 * CGFloat(depth)), hang = scale.scaledValue(for: 28)
            let words = (marker.isEmpty ? "" : marker + "\t") + line.text
            return [piece(words + end, body, paragraph(gap: gap, first: lead + (marker.isEmpty ? hang : 0), rest: lead + hang))]
        case .code:
            let font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular))
            // Every line of code is a paragraph of its own here, and only the last one ends the code.
            let start = line.text.lastIndex(of: "\n").map { line.text.index(after: $0) } ?? line.text.startIndex
            return [piece(String(line.text[..<start]), font, paragraph(gap: 0)),
                    piece(line.text[start...] + end, font, paragraph(gap: gap))]
        }
    }

    /// `first` and `rest`: where the first line begins, and the others.
    private static func paragraph(gap: CGFloat, first: CGFloat = 0, rest: CGFloat = 0) -> NSParagraphStyle {
        guard let style = NSParagraphStyle.default.mutableCopy() as? NSMutableParagraphStyle else { return .default }
        style.lineSpacing = 3
        style.paragraphSpacing = gap
        style.firstLineHeadIndent = first
        style.headIndent = rest
        if rest > 0 {
            // Apple's own stops, one every 28 points, would come before this one at larger text sizes.
            for stop in NSParagraphStyle.default.tabStops { style.removeTabStop(stop) }
            style.addTabStop(NSTextTab(textAlignment: .left, location: rest))
        }
        return style
    }

    private static func piece(_ words: String, _ font: UIFont, _ paragraph: NSParagraphStyle) -> NSAttributedString {
        NSAttributedString(string: words, attributes: [
            .font: font, .foregroundColor: UIColor(ZerosColor.ink), .paragraphStyle: paragraph,
        ])
    }
}
