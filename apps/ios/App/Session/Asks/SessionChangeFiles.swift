import SwiftUI
import ZerosCore

/// One line per file with what comes and goes, and under the opened one its lines. One is open at a time.
struct SessionChangeFiles: View {
    let preview: SessionChangePreview
    var showAll = false
    /// The file you opened; before that, the first one that has lines.
    @State private var picked: Int?

    private struct Drawn: Identifiable {
        let file: SessionChangePreview.File
        let lines: SessionFileLines?
        var id: Int { file.id }
    }

    var body: some View {
        let files = preview.files.map { Drawn(file: $0, lines: SessionFileLines($0.source)) }
        let open = picked ?? files.first { $0.lines != nil }?.id
        VStack(alignment: .leading, spacing: 2) {
            ForEach(files) { drawn in
                SessionFileRow(file: drawn.file, lines: drawn.lines, open: showAll || drawn.id == open) { picked = drawn.id }
                if showAll || drawn.id == open, let lines = drawn.lines { SessionLinesBox(lines: lines, isOne: files.count == 1) }
            }
        }
    }
}

/// A file's name and its counts. A closed file that has lines opens on tap.
private struct SessionFileRow: View {
    let file: SessionChangePreview.File
    let lines: SessionFileLines?
    let open: Bool
    let show: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if lines == nil || open {
            words
        } else {
            Button(action: show) { words }.buttonStyle(.plain).accessibilityHint("Shows the lines")
        }
    }

    private var words: some View {
        // Beside the largest counts a name would be two letters long, so they stand under it there.
        let isLarge = typeSize.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            SessionFileTag(name: file.label)
            if !isLarge { Spacer(minLength: 4) }
            if let lines {
                HStack(spacing: 8) {
                    counts(lines)
                    if !open { RowChevron() }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: file.path))
        .accessibilityValue(lines.map { Text("\($0.added) lines added, \($0.removed) removed") } ?? Text(verbatim: ""))
    }

    private func counts(_ lines: SessionFileLines) -> some View {
        HStack(spacing: 6) {
            if lines.added > 0 { Text(verbatim: "+\(lines.added)").foregroundStyle(ZerosColor.additionText) }
            if lines.removed > 0 { Text(verbatim: "−\(lines.removed)").foregroundStyle(ZerosColor.deletionText) }
        }
        .boardFont(13, design: .monospaced, relativeTo: .footnote)
        .fixedSize()
    }
}

/// A file's name with its mark, as the chat writes it in a text.
private struct SessionFileTag: View {
    let name: String

    var body: some View {
        let color = SessionFileMark.color(name)
        HStack(spacing: 6) {
            Text(verbatim: SessionFileMark.letter(name)).font(.system(size: 9, weight: .bold)).foregroundStyle(color)
                .frame(width: 14, height: 14)
                .background(color.opacity(0.133), in: .rect(cornerRadius: 4))
                .accessibilityHidden(true)
            Text(verbatim: name).boardFont(14).foregroundStyle(ZerosColor.ink).lineLimit(1).truncationMode(.middle)
        }
        .padding(.leading, 5).padding(.trailing, 8).frame(minHeight: 26)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 7))
        .overlay { RoundedRectangle(cornerRadius: 7).strokeBorder(Color("border3")) }
    }
}

/// The lines themselves, red for what goes and green for what comes. Long lines move sideways, all together.
private struct SessionLinesBox: View {
    let lines: SessionFileLines
    /// The only file. Beside others the box is lower, so that all of them stay in sight.
    let isOne: Bool
    @ScaledMetric(relativeTo: .footnote) private var line: CGFloat = 18.5
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            // The largest lines scroll with their card, as a command does.
            if typeSize.isAccessibilitySize {
                words
            } else {
                ScrollView { words }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: 6 + line * (isOne ? 8 : 3)).fixedSize(horizontal: false, vertical: true)
            }
        }
        .background(Color.black.opacity(0.3))
        .clipShape(.rect(cornerRadius: SessionCardMetrics.codeRadius))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ask-lines")
    }

    private var words: some View {
        let numbered = lines.lines.contains { $0.number != nil }
        return VStack(alignment: .leading, spacing: 0) {
            ScrollView(.horizontal) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.lines.enumerated()), id: \.offset) { _, line in
                        SessionLineRow(line: line, numbered: numbered)
                    }
                }
            }
            .scrollIndicators(.hidden)
            if lines.more > 0 {
                Text("… ^[\(lines.more) more line](inflect: true)").foregroundStyle(ZerosColor.secondary)
                    .padding(.horizontal, 12).padding(.top, 4)
            }
        }
        .boardFont(13, design: .monospaced, relativeTo: .footnote)
        .padding(.top, 6).padding(.bottom, 8)
    }
}

private struct SessionLineRow: View {
    let line: ToolDiff.Line
    let numbered: Bool
    @ScaledMetric(relativeTo: .footnote) private var largeMark: CGFloat = 12
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            if numbered {
                Text(verbatim: line.number.map(String.init) ?? "").foregroundStyle(ZerosColor.secondary)
                    .frame(minWidth: 30, alignment: .trailing).padding(.trailing, 8)
            }
            Text(verbatim: mark).foregroundStyle(tone).frame(width: typeSize.isAccessibilitySize ? largeMark : 12, alignment: .leading)
                .padding(.leading, numbered ? 0 : 12)
            Text(verbatim: line.text.isEmpty ? " " : line.text)
                .foregroundStyle(line.change == .context ? ZerosColor.secondary : ZerosColor.ink)
                .fixedSize().padding(.trailing, 12)
        }
        .padding(.vertical, 1.5)
        // The colour runs on past the line's end to the edge of the box, which cuts it.
        .background(alignment: .leading) { changed.frame(width: 4000) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: spoken))
    }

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
        case .context, .gap: ZerosColor.secondary
        }
    }

    private var changed: Color { line.change == .context || line.change == .gap ? .clear : tone.opacity(0.13) }

    private var spoken: String {
        switch line.change {
        case .removed: String(localized: "Removed: \(line.text)")
        case .added: String(localized: "Added: \(line.text)")
        case .context: line.text
        case .gap: String(localized: "Lines not shown")
        }
    }
}
