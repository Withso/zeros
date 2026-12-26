import SwiftUI
import UIKit

/// A text file with its line numbers, in Geist Mono, moving both ways. Only the rows on screen and a few around them
/// are there, so a file of two million bytes opens as fast as a small one. Apple's text view shows each piece, for its
/// own selection and Copy, which SwiftUI's text has only for the whole of it.
struct SessionCodeView: UIViewRepresentable {
    let text: SessionFileText
    let language: String?
    /// The line to open at, lightly marked.
    var line: Int?
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 13
    @Environment(\.colorSchemeContrast) private var contrast

    func makeUIView(context: Context) -> SessionCodeScroll { SessionCodeScroll(frame: .zero) }

    func updateUIView(_ view: SessionCodeScroll, context: Context) {
        view.show(text, language: language, line: line, size: size, strongNumbers: contrast == .increased)
    }
}

/// The sizes of the page of a file, in points, for a size of its letters.
nonisolated struct SessionCodeMetrics: Equatable, Sendable {
    /// The width of one letter.
    let letter: CGFloat
    let row: CGFloat
    /// From the page's side to the end of the numbers.
    let numbers: CGFloat
    static let gap: CGFloat = 12, top: CGFloat = 10, trailing: CGFloat = 16

    init(size: CGFloat, letter: CGFloat, lines: Int) {
        self.letter = letter
        row = (size * 21 / 13).rounded()
        numbers = max(34, 6 + (CGFloat(String(max(1, lines)).count) * letter).rounded(.up))
    }

    var code: CGFloat { numbers + Self.gap }

    func width(columns: Int) -> CGFloat { (CGFloat(columns + 1) * letter).rounded(.up) }

    /// The rows in a stretch of the page.
    func rows(from top: CGFloat, height: CGFloat) -> Range<Int> {
        let first = max(0, Int(((top - Self.top) / row).rounded(.down)))
        return first..<max(first, Int(((top + height - Self.top) / row).rounded(.up)))
    }
}

final class SessionCodeScroll: UIScrollView {
    /// What the page was made of last.
    private struct Page: Equatable {
        let text: SessionFileText
        let language: String?
        let line: Int?
        let size: CGFloat
        let strongNumbers: Bool
    }

    private var page: Page?
    private var metrics = SessionCodeMetrics(size: 13, letter: 7.8, lines: 1)
    private var shown: [Int: SessionCodePiece] = [:]
    private var painting: [Int: Task<Void, Never>] = [:]
    private var paint: [Int: [SessionCodePaint]] = [:]
    private let mark = UIView()
    /// It hasn't gone to its line yet.
    private var arrives = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        // One way at a time, so reading down doesn't slide to the side.
        isDirectionalLockEnabled = true
        alwaysBounceVertical = true
        mark.isUserInteractionEnabled = false
        mark.backgroundColor = UIColor(ZerosColor.ink.opacity(0.08))
        accessibilityIdentifier = "file-text"
        addSubview(mark)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("Never in a nib") }

    func show(_ text: SessionFileText, language: String?, line: Int?, size: CGFloat, strongNumbers: Bool) {
        let next = Page(text: text, language: language, line: line, size: size, strongNumbers: strongNumbers)
        guard next != page else { return }
        arrives = page?.text != text
        if page?.text != text { paint = [:] }
        page = next
        for index in shown.keys { hide(index) }
        metrics = SessionCodeMetrics(size: size, letter: SessionCodePiece.letter(size), lines: text.lines)
        contentSize = CGSize(width: metrics.code + metrics.width(columns: text.columns) + SessionCodeMetrics.trailing,
                             height: SessionCodeMetrics.top * 2 + CGFloat(text.rows) * metrics.row)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let page, bounds.height > 0 else { return }
        placeMark(page)
        if arrives {
            arrives = false
            goToLine(page)
        }
        let rows = metrics.rows(from: contentOffset.y - bounds.height / 2, height: bounds.height * 2)
        let wanted = page.text.pieces(in: rows)
        for index in shown.keys where !wanted.contains(index) && shown[index]?.hasSelection != true { hide(index) }
        for index in wanted where shown[index] == nil { add(index, of: page) }
    }

    private func placeMark(_ page: Page) {
        guard let line = page.line, let row = page.text.row(of: line) else { return mark.isHidden = true }
        mark.isHidden = false
        mark.frame = CGRect(x: 0, y: SessionCodeMetrics.top + CGFloat(row) * metrics.row,
                            width: max(bounds.width, contentSize.width), height: CGFloat(page.text.height(of: line)) * metrics.row)
    }

    /// The line stands in the upper third, with what is above it in sight.
    private func goToLine(_ page: Page) {
        guard let row = page.line.flatMap(page.text.row) else { return }
        let top = SessionCodeMetrics.top + CGFloat(row) * metrics.row - bounds.height / 3
        let last = contentSize.height + adjustedContentInset.bottom - bounds.height
        contentOffset = CGPoint(x: 0, y: max(0, min(top, last)))
    }

    private func hide(_ index: Int) {
        shown.removeValue(forKey: index)?.removeFromSuperview()
        painting.removeValue(forKey: index)?.cancel()
    }

    private func add(_ index: Int, of page: Page) {
        let piece = page.text.pieces[index]
        let view = SessionCodePiece(piece, size: page.size, metrics: metrics, strongNumbers: page.strongNumbers)
        view.frame = CGRect(x: 0, y: SessionCodeMetrics.top + CGFloat(piece.firstRow) * metrics.row,
                            width: contentSize.width, height: CGFloat(piece.rows) * metrics.row)
        addSubview(view)
        shown[index] = view
        if let paint = paint[index] { return view.paint(paint) }
        // The words are there at once and get their colours a moment later.
        let language = page.language
        painting[index] = Task { [weak self] in
            let paint = await SessionCodePaint.read(piece.code, language: language)
            guard !Task.isCancelled, let self else { return }
            self.paint[index] = paint
            self.shown[index]?.paint(paint)
        }
    }
}

/// A stretch of code in one colour, by its place in Apple's older kind of text.
nonisolated struct SessionCodePaint: Equatable, Sendable {
    let range: NSRange
    let color: UIColor

    @concurrent static func read(_ code: String, language: String?) async -> [SessionCodePaint] {
        let text = SessionCodeColors.color(code, language: language)
        var paint: [SessionCodePaint] = [], start = 0
        for run in text.runs {
            let length = String(text[run.range].characters).utf16.count
            if let color = run[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] {
                paint.append(Self(range: NSRange(location: start, length: length), color: UIColor(color)))
            }
            start += length
        }
        return paint
    }
}

/// Some rows of a file: their numbers and their code beside each other.
final class SessionCodePiece: UIView {
    private let code = UITextView()
    private let length: Int

    static func font(_ size: CGFloat) -> UIFont {
        UIFont(name: "GeistMono-Regular", size: size) ?? .monospacedSystemFont(ofSize: size, weight: .regular)
    }

    static func letter(_ size: CGFloat) -> CGFloat { NSString("0").size(withAttributes: [.font: font(size)]).width }

    var hasSelection: Bool { code.selectedRange.length > 0 }

    init(_ piece: SessionFileText.Piece, size: CGFloat, metrics: SessionCodeMetrics, strongNumbers: Bool) {
        length = piece.code.utf16.count
        super.init(frame: .zero)
        let height = CGFloat(piece.rows) * metrics.row
        let numbers = UITextView()
        numbers.attributedText = Self.text(piece.numbers, size: size, metrics: metrics, alignment: .right,
                                           color: UIColor(ZerosColor.quiet.opacity(strongNumbers ? 1 : 0.61)))
        numbers.isUserInteractionEnabled = false
        numbers.isAccessibilityElement = false
        numbers.accessibilityElementsHidden = true
        numbers.frame = CGRect(x: 0, y: 0, width: metrics.numbers, height: height)
        code.attributedText = Self.text(piece.code, size: size, metrics: metrics, alignment: .left, color: UIColor(ZerosColor.ink))
        code.accessibilityIdentifier = "file-code"
        for view in [numbers, code] {
            view.isEditable = false
            view.isScrollEnabled = false
            view.backgroundColor = .clear
            view.textContainerInset = .zero
            view.textContainer.lineFragmentPadding = 0
            addSubview(view)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("Never in a nib") }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let numbers = subviews.first else { return }
        let left = numbers.frame.maxX + SessionCodeMetrics.gap
        code.frame = CGRect(x: left, y: 0, width: bounds.width - left, height: bounds.height)
    }

    func paint(_ paint: [SessionCodePaint]) {
        let text = code.textStorage
        guard text.length == length else { return }
        text.beginEditing()
        for part in paint where part.range.upperBound <= length { text.addAttribute(.foregroundColor, value: part.color, range: part.range) }
        text.endEditing()
    }

    private static func text(_ words: String, size: CGFloat, metrics: SessionCodeMetrics, alignment: NSTextAlignment,
                             color: UIColor) -> NSAttributedString {
        let font = font(size), style = NSMutableParagraphStyle()
        style.minimumLineHeight = metrics.row
        style.maximumLineHeight = metrics.row
        style.alignment = alignment
        style.lineBreakMode = .byClipping
        style.tabStops = []
        style.defaultTabInterval = metrics.letter * 4
        // Apple puts the room of a higher line above its letters; half of it belongs under them.
        return NSAttributedString(string: words, attributes: [
            .font: font, .foregroundColor: color, .paragraphStyle: style, .baselineOffset: (metrics.row - font.lineHeight) / 2,
            // Two signs such as "->" stay two, as wide as the count of letters says.
            .ligature: 0,
        ])
    }
}
