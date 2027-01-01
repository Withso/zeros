import SwiftUI
import UIKit

/// The boxes of an open step.
struct SessionStepBoxList: View {
    let boxes: [SessionBoxFace]
    let model: SessionModel
    let unfold: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            ForEach(boxes) { box in
                SessionStepBoxView(box: box, model: model) { unfold(box.id) }
            }
            if boxes.isEmpty {
                Text("Nothing more to show").boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.secondary)
                    .padding(.horizontal, 16)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SessionStepBoxView: View {
    let box: SessionBoxFace
    let model: SessionModel
    let unfold: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title = box.title { SessionStepBoxHead(title: title, box: box, unfold: unfold) }
            content
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("box-" + (box.title ?? "words"))
    }

    @ViewBuilder private var content: some View {
        switch box.content {
        case let .text(words, endsLast):
            VStack(alignment: .leading, spacing: 6) {
                if endsLast, let missing = box.missing { SessionStepBoxNote(words: missing) }
                SessionStepCode(words: words)
                if !endsLast, let missing = box.missing { SessionStepBoxNote(words: missing) }
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            .modifier(SessionStepBoxShape())
        case .change(let lines):
            VStack(alignment: .leading, spacing: 6) {
                SessionStepChange(lines: lines)
                if let missing = box.missing { SessionStepBoxNote(words: missing).padding(.horizontal, 16) }
            }
            .padding(.vertical, 8)
            .modifier(SessionStepBoxShape())
        case .words(let blocks):
            SessionMarkdown(blocks: blocks, model: model)
                .padding(.horizontal, 16).padding(.vertical, 14)
                .modifier(SessionStepBoxShape())
                .contextMenu {
                    Button { SessionStepBoxHead.copy(box.copyText) } label: { Label("Copy", image: "lucide-copy") }
                }
        case .pictures(let pictures):
            ForEach(pictures) { SessionPictureView(picture: $0, model: model) }
        }
    }
}

/// A box's title, with its copy button, and with the way to its other lines when it is long.
private struct SessionStepBoxHead: View {
    let title: String
    let box: SessionBoxFace
    let unfold: () -> Void
    @State private var copied = false

    var body: some View {
        HStack(spacing: 7) {
            if box.isError {
                Image("lucide-triangle-alert").boardFont(14, weight: .medium, relativeTo: .callout)
                    .foregroundStyle(ZerosColor.deletionText).accessibilityHidden(true)
            }
            Text(verbatim: title).boardFont(16, relativeTo: .callout)
                .foregroundStyle(box.isError ? ZerosColor.deletionText : ZerosColor.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            if box.reach != .all {
                Button(action: unfold) {
                    Text(box.reach == .part ? "Show all" : "Show less").boardFont(15).foregroundStyle(ZerosColor.secondary)
                        .padding(.horizontal, 12).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .padding(.vertical, -11)
            }
            Button {
                Self.copy(box.copyText)
                copied = true
            } label: {
                Image(copied ? "lucide-check" : "lucide-copy").boardFont(15, weight: .medium, relativeTo: .callout)
                    .foregroundStyle(ZerosColor.secondary)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            // The icon ends where the words of the box begin at the other side.
            .padding(.vertical, -11).padding(.horizontal, -14)
            .accessibilityLabel(copied ? Text("Copied") : Text("Copy \(title)"))
            .accessibilityIdentifier("copy-" + title)
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 26)
        .task(id: copied) {
            guard copied else { return }
            do { try await Task.sleep(for: SessionNotice.duration(.seconds(2))) } catch { return }
            copied = false
        }
    }

    static func copy(_ text: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
    }
}

private struct SessionStepBoxShape: ViewModifier {
    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.black.opacity(0.24))
            .clipShape(.rect(cornerRadius: 20))
            .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(Color.white.opacity(0.12), lineWidth: 0.5) }
    }
}

private struct SessionStepBoxNote: View {
    let words: String

    var body: some View {
        Text(verbatim: words).boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary)
    }
}

/// A command or what it printed, in lines of 20 points that wrap.
private struct SessionStepCode: View {
    let words: AttributedString
    @ScaledMetric(relativeTo: .subheadline) private var leading = 2.4

    var body: some View {
        Text(words).font(.custom("GeistMono-Regular", size: 13.5, relativeTo: .subheadline))
            .foregroundStyle(ZerosColor.ink)
            .lineSpacing(leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, leading / 2)
            .textSelection(.enabled)
    }
}

/// The lines of a change, red for what goes and green for what comes. Long lines move sideways, all together.
private struct SessionStepChange: View {
    let lines: [SessionBoxFace.Line]

    var body: some View {
        let numbered = lines.contains { $0.number != nil }
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    SessionStepChangeLine(line: line, numbered: numbered)
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }
}

private struct SessionStepChangeLine: View {
    let line: SessionBoxFace.Line
    let numbered: Bool
    @ScaledMetric(relativeTo: .footnote) private var height = 19.0
    @ScaledMetric(relativeTo: .footnote) private var numbers = 30.0
    @ScaledMetric(relativeTo: .footnote) private var sign = 12.0

    var body: some View {
        HStack(spacing: 0) {
            if numbered {
                // On the red and the green the quiet grey would be too weak to read.
                Text(verbatim: line.number.map(String.init) ?? "").foregroundStyle(changed ? ZerosColor.secondary : ZerosColor.quiet)
                    .frame(minWidth: numbers, alignment: .trailing).padding(.trailing, 8)
            }
            Text(verbatim: mark).foregroundStyle(tone)
                .frame(width: sign, alignment: .leading).padding(.leading, numbered ? 0 : 16)
            Text(line.text).foregroundStyle(changed ? ZerosColor.ink : ZerosColor.secondary)
                .padding(.trailing, 16)
        }
        .font(.custom("GeistMono-Regular", size: 12.5, relativeTo: .footnote))
        .lineLimit(1).fixedSize()
        .frame(minHeight: height)
        // The colour runs on past the line's end to the edge of the box, which cuts it.
        .background(alignment: .leading) { (changed ? tone.opacity(0.13) : .clear).frame(width: 4000) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: spoken))
    }

    private var changed: Bool { line.change == .added || line.change == .removed }

    private var mark: String {
        switch line.change {
        case .removed: "-"
        case .added: "+"
        case .gap: "⋯"
        case .context: ""
        }
    }

    private var tone: Color {
        switch line.change {
        case .removed: ZerosColor.deletionText
        case .added: ZerosColor.additionText
        case .context, .gap: ZerosColor.quiet
        }
    }

    private var spoken: String {
        let words = String(line.text.characters)
        switch line.change {
        case .removed: return String(localized: "Removed: \(words)")
        case .added: return String(localized: "Added: \(words)")
        case .context: return words
        case .gap: return String(localized: "Lines left out")
        }
    }
}
