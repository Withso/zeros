import SwiftUI
import UIKit
import ZerosCore

/// The changed lines of a file with what stands around them. Long lines aren't wrapped: everything moves sideways
/// together, and only the words over each part stay.
struct SessionDiffView: View {
    let passages: [FileChange.Passage]
    /// The room on the screen, and what the longest line needs.
    @State private var space: CGFloat = 0
    @State private var needed: CGFloat = 0
    @State private var longest: FileChange.Line?
    @State private var digits = 2

    var body: some View {
        ScrollView([.vertical, .horizontal]) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(passages.indices, id: \.self) { index in
                    SessionPassageHeader(passage: passages[index], first: index == 0, width: space)
                    ForEach(passages[index].lines.indices, id: \.self) { line in
                        SessionDiffLine(line: passages[index].lines[line], digits: digits)
                    }
                }
            }
            .padding(.bottom, 16)
            .frame(width: max(space, needed), alignment: .leading)
            .background(alignment: .topLeading) { measure }
            .background { SessionStraightScrolling() }
        }
        .defaultScrollAnchor(.topLeading)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { space = $0 }
        .onChange(of: passages, initial: true) { _, passages in
            longest = SessionDiffWords.longest(passages)
            digits = SessionDiffWords.digits(passages)
        }
        .accessibilityIdentifier("file-lines")
    }

    /// The longest line once more, unseen: a lazy stack only knows the lines on screen, and would jump as it scrolls.
    @ViewBuilder private var measure: some View {
        if let longest {
            SessionDiffLine(line: longest, digits: digits)
                .fixedSize()
                .hidden()
                .accessibilityHidden(true)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { needed = $0 }
        }
    }
}

nonisolated enum SessionDiffWords {
    /// A line longer than this is cut on screen. Shared, it is whole.
    static let limit = 1_000

    static func shown(_ line: FileChange.Line) -> String { String(line.text.prefix(limit)) }

    static func longest(_ passages: [FileChange.Passage]) -> FileChange.Line? {
        passages.lazy.flatMap(\.lines).max { width($0) < width($1) }
    }

    /// In columns of a monospaced font: a letter of Chinese or Japanese, or an emoji, takes two.
    private static func width(_ line: FileChange.Line) -> Int {
        line.text.utf8.count == line.text.utf16.count ? min(line.text.utf8.count, limit)
            : line.text.prefix(limit).reduce(0) { $0 + ($1.unicodeScalars.contains { $0.value >= 0x1100 } ? 2 : 1) }
    }

    /// How many digits the highest line number has, at least two.
    static func digits(_ passages: [FileChange.Passage]) -> Int {
        max(2, String(passages.last?.lines.map(\.number).max() ?? 0).count)
    }

    static func title(_ passage: FileChange.Passage) -> String {
        guard let range = passage.range else { return "" }
        return range.count == 1 ? String(localized: "Line \(String(range.lowerBound))")
            : String(localized: "Lines \(String(range.lowerBound)) to \(String(range.upperBound))")
    }

    /// For VoiceOver: "Line 26, removed, let waiting: Bool".
    static func spoken(_ line: FileChange.Line) -> String {
        let text = shown(line).trimmingCharacters(in: .whitespaces)
        var parts = [String(localized: "Line \(String(line.number))")]
        switch line.kind {
        case .added: parts.append(String(localized: "added"))
        case .removed: parts.append(String(localized: "removed"))
        case .context: break
        }
        parts.append(text.isEmpty ? String(localized: "empty") : text)
        return parts.joined(separator: ", ")
    }
}

/// "Lines 24 to 40", with what they add and remove. It stays where it is while the lines move sideways.
private struct SessionPassageHeader: View {
    let passage: FileChange.Passage
    let first: Bool
    let width: CGFloat

    var body: some View {
        HStack(spacing: 8) {
            Text(verbatim: SessionDiffWords.title(passage)).boardFont(14).foregroundStyle(ZerosColor.secondary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            SessionLineCounts(added: passage.additions, removed: passage.deletions)
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .frame(width: max(width, 0))
        .overlay(alignment: .top) { if !first { SessionHairline() } }
        .padding(.top, first ? 0 : 12)
        .visualEffect { content, place in content.offset(x: max(0, -place.frame(in: .scrollView).minX)) }
    }
}

private struct SessionDiffLine: View {
    let line: FileChange.Line
    let digits: Int
    /// One digit of the numbers, and a line's height.
    @ScaledMetric(relativeTo: .footnote) private var digit: CGFloat = 8
    @ScaledMetric(relativeTo: .footnote) private var height: CGFloat = 21

    var body: some View {
        HStack(spacing: 0) {
            Text(verbatim: String(line.number)).foregroundStyle(ZerosColor.secondary)
                .frame(minWidth: digit * CGFloat(digits), alignment: .trailing)
            Text(verbatim: mark).foregroundStyle(tone).frame(width: digit * 2.5)
            Text(verbatim: SessionDiffWords.shown(line)).foregroundStyle(line.kind == .context ? ZerosColor.secondary : ZerosColor.ink)
        }
        .lineLimit(1).fixedSize()
        .boardFont(13, design: .monospaced, relativeTo: .footnote)
        .padding(.leading, 12).padding(.trailing, 16)
        .frame(minHeight: height)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(line.kind == .context ? .clear : tone.opacity(0.13))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: SessionDiffWords.spoken(line)))
    }

    private var mark: String { line.kind == .added ? "+" : line.kind == .removed ? "−" : "" }
    private var tone: Color {
        switch line.kind {
        case .added: ZerosColor.additionText
        case .removed: ZerosColor.deletionText
        case .context: ZerosColor.secondary
        }
    }
}

/// Keeps a swipe down from also moving the lines a little sideways. SwiftUI can't ask its scroll view for that.
private struct SessionStraightScrolling: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView { Finder() }
    func updateUIView(_ view: UIView, context: Context) {}

    private final class Finder: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            isUserInteractionEnabled = false
            var parent = superview
            while let place = parent {
                if let scroll = place as? UIScrollView { scroll.isDirectionalLockEnabled = true; return }
                parent = place.superview
            }
        }
    }
}
