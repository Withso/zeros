import SwiftUI
import ZerosCore

actor TranscriptMarkdownCache {
    private final class Cached: NSObject {
        let source: String
        let blocks: [MarkdownBlock]
        init(_ source: String, _ blocks: [MarkdownBlock]) { self.source = source; self.blocks = blocks }
    }
    private final class CachedDiff: NSObject {
        let payload: String
        let diff: ToolDiff?
        init(_ payload: String, _ diff: ToolDiff?) { self.payload = payload; self.diff = diff }
    }
    private let entries = NSCache<NSString, Cached>()
    /// An edit's lines are compared once per payload, not on every new revision of the chat.
    private let diffs = NSCache<NSString, CachedDiff>()

    init() {
        entries.countLimit = 128
        entries.totalCostLimit = 2 * 1024 * 1024
        diffs.countLimit = 256
        diffs.totalCostLimit = 4 * 1024 * 1024
    }

    func prepare(_ read: ChatCacheRead) -> TranscriptPage {
        TranscriptPage(read: read, markdown: blocks, diffs: diff)
    }

    private func diff(id: String, payload: String, build: () -> ToolDiff?) -> ToolDiff? {
        if let cached = diffs.object(forKey: id as NSString), cached.payload == payload { return cached.diff }
        let made = build()
        diffs.setObject(CachedDiff(payload, made), forKey: id as NSString, cost: payload.utf8.count)
        return made
    }

    private func blocks(id: String, source: String) -> [MarkdownBlock] {
        if let cached = entries.object(forKey: id as NSString), cached.source == source { return cached.blocks }
        let parsed = MarkdownBlock.parse(source)
        entries.setObject(Cached(source, parsed), forKey: id as NSString, cost: source.utf8.count)
        return parsed
    }
}

nonisolated enum MarkdownBlock: Equatable, Sendable {
    case prose(AttributedString), heading(Int, AttributedString), code(String, language: String?), table([[AttributedString]])

    static func parse(_ source: String) -> [Self] {
        guard let rich = try? AttributedString(markdown: source) else { return [.prose(AttributedString(source))] }
        var blocks: [Self] = []
        var table: [[AttributedString]] = []
        var tableID: Int?
        var rowID: Int?
        func flush() {
            if !table.isEmpty { blocks.append(.table(table)); table = [] }
            tableID = nil
            rowID = nil
        }
        for (intent, range) in rich.runs[\.presentationIntent] {
            let chain = intent?.components ?? []
            var span = AttributedString(rich[range])
            span.presentationIntent = nil
            if case .tableCell(let column) = chain.first?.kind, chain.count >= 3 {
                if chain[2].identity != tableID { flush(); tableID = chain[2].identity }
                if chain[1].identity != rowID { table.append([]); rowID = chain[1].identity }
                while table[table.count - 1].count < column { table[table.count - 1].append("") }
                table[table.count - 1].append(span)
                continue
            }
            flush()
            if case .codeBlock(let language) = chain.first?.kind {
                blocks.append(.code(String(span.characters), language: language.flatMap { $0.isEmpty ? nil : $0 }))
            } else if case .header(let level) = chain.first?.kind {
                blocks.append(.heading(level, span))
            } else {
                if let ordinal = chain.compactMap({ component -> Int? in
                    if case .listItem(let ordinal) = component.kind { ordinal } else { nil }
                }).first {
                    let ordered = chain.first(where: { $0.kind == .orderedList || $0.kind == .unorderedList })
                    span = AttributedString(ordered?.kind == .orderedList ? "\(ordinal). " : "• ") + span
                }
                blocks.append(.prose(span))
            }
        }
        flush()
        return blocks
    }
}

/// The blocks as they are drawn: a block on its own, or a run of list items drawn as one list.
nonisolated enum MarkdownRun: Equatable, Sendable, Identifiable {
    case block(Int), list([Int])

    /// The run's first block, which stays the same while a streamed list grows.
    var id: Int {
        switch self {
        case .block(let index): index
        case .list(let items): items[0]
        }
    }

    static func runs(_ blocks: [MarkdownBlock]) -> [Self] {
        var runs: [Self] = []
        for index in blocks.indices {
            guard case .prose(let text) = blocks[index], TranscriptMarkdown.listItem(text) != nil else {
                runs.append(.block(index))
                continue
            }
            if case .list(let items) = runs.last {
                runs[runs.count - 1] = .list(items + [index])
            } else {
                runs.append(.list([index]))
            }
        }
        return runs
    }

    /// The marker that sets a list's marker column: the longest, so that "9." and "10." end together and every item's
    /// words start at the same place.
    static func widestMarker(_ markers: [String]) -> String {
        markers.max { $0.count < $1.count } ?? ""
    }
}

struct TranscriptMarkdown: View {
    let blocks: [MarkdownBlock]
    var copy: (String) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(MarkdownRun.runs(blocks)) { run in
                switch run {
                case .block(let index):
                    block(index)
                case .list(let items):
                    list(items)
                }
            }
        }
        // Long-press opens the message menu (Copy, Copy as Markdown, Select text, Share), not a text selection.
        .tint(Color("accent-text"))
        .environment(\.openURL, OpenURLAction { url in
            ["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil ? .systemAction : .discarded
        })
    }

    /// The items of one list, closer together than paragraphs, as on the Chat board.
    private func list(_ items: [Int]) -> some View {
        let entries = items.compactMap { index -> MarkdownListEntry? in
            guard case .prose(let text) = blocks[index], let item = Self.listItem(text) else { return nil }
            return MarkdownListEntry(id: index, marker: item.marker, words: Self.styled(item.words))
        }
        let widest = MarkdownRun.widestMarker(entries.map(\.marker))
        return VStack(alignment: .leading, spacing: 8) {
            ForEach(entries) { entry in
                MarkdownListItem(marker: entry.marker, widest: widest, words: entry.words)
            }
        }
    }

    @ViewBuilder private func block(_ index: Int) -> some View {
        switch blocks[index] {
        case .prose(let text):
            Text(Self.styled(text)).font(.body).lineSpacing(2).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        case let .heading(level, text):
            Text(Self.styled(text)).font(level == 1 ? .title2.bold() : level == 2 ? .title3.weight(.semibold) : .headline)
                .foregroundStyle(ZerosColor.ink).fixedSize(horizontal: false, vertical: true)
                .padding(.top, index == 0 ? 0 : 4)
                .accessibilityAddTraits(.isHeader)
        case let .code(text, language):
            CodeBlock(text: text.last == "\n" ? String(text.dropLast()) : text, language: language, copy: copy)
        case .table(let rows):
            MarkdownTable(rows: rows)
        }
    }

    /// A list item's marker ("•" or "2.") and its words, as the parser writes them at the start of the line.
    nonisolated static func listItem(_ text: AttributedString) -> (marker: String, words: AttributedString)? {
        let characters = String(text.characters)
        let marker: Substring
        if characters.hasPrefix("• ") {
            marker = characters.prefix(1)
        } else if let dot = characters.firstIndex(of: "."), dot > characters.startIndex,
                  characters[..<dot].allSatisfy({ $0.isASCII && $0.isNumber }), characters[characters.index(after: dot)...].hasPrefix(" ") {
            marker = characters[...dot]
        } else {
            return nil
        }
        let start = text.characters.index(text.startIndex, offsetBy: marker.count + 1)
        return (String(marker), AttributedString(text[start...]))
    }

    /// Inline code in Geist Mono, as on the Mac; links in the accent colour. A fill behind it fails the contrast audit,
    /// which measures the text against the line around it.
    static func styled(_ text: AttributedString) -> AttributedString {
        var styled = text
        for (intent, range) in text.runs[\.inlinePresentationIntent] where intent?.contains(.code) == true {
            styled[range].font = ZerosType.inlineCode
        }
        return styled
    }
}

private nonisolated struct MarkdownListEntry: Identifiable {
    let id: Int
    let marker: String
    let words: AttributedString
}

/// A list item as the Chat board draws it: the marker in its own quieter column and the words 10pt after it, so a
/// wrapped item hangs under its words. The marker is the secondary grey, not the board's quieter one, which fails the
/// contrast audit on the card.
private struct MarkdownListItem: View {
    let marker: String
    /// The list's widest marker, which every item's column is as wide as.
    let widest: String
    let words: AttributedString
    /// The board's 18pt column, growing with the text.
    @ScaledMetric(relativeTo: .body) private var column: CGFloat = 18

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            ZStack(alignment: .trailing) {
                Text(verbatim: widest).hidden().accessibilityHidden(true)
                Text(verbatim: marker).foregroundStyle(ZerosColor.secondary)
            }
            .monospacedDigit()
            .frame(minWidth: column, alignment: .leading)
            // A number says where the item falls; a bullet says nothing VoiceOver needs.
            .accessibilityHidden(marker == "•")
            Text(words).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.body).lineSpacing(2)
        .accessibilityElement(children: .combine)
    }
}

/// A fenced code block: its language and a Copy button above Geist Mono that scrolls sideways, never wraps. Code
/// wider than the box fades at the edge it continues past and offers Expand, as on the Chat board.
private struct CodeBlock: View {
    let text: String
    let language: String?
    let copy: (String) -> Void
    @State private var copied = false
    @State private var edges = SidewaysEdges()
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Text(verbatim: language ?? "code").font(ZerosType.codeLabel).foregroundStyle(ZerosColor.secondary)
                    .textSelection(.disabled).accessibilityHidden(true)
                Spacer()
                if edges.overflows {
                    Button { expanded = true } label: { headerIcon("lucide-maximize-2") }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Expand code")
                }
                Button {
                    copy(text)
                    copied = true
                } label: { headerIcon(copied ? "lucide-check" : "lucide-copy") }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, 14)
            Divider().overlay(Color("border2"))
            SidewaysScroll(edges: $edges) { code }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: (language.map { $0 + " code: " } ?? "Code: ") + text))
        }
        .background(ZerosColor.surface, in: .rect(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color("border2")) }
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
        .fullScreenCover(isPresented: $expanded) {
            ExpandedView(title: language ?? String(localized: "Code")) {
                code.textSelection(.enabled)
                    .background(ZerosColor.surface, in: .rect(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color("border2")) }
            }
        }
    }

    private var code: some View {
        Text(verbatim: text).font(ZerosType.code).foregroundStyle(ZerosColor.ink)
            .lineSpacing(4).padding(14).frame(minHeight: 44)
    }

    private func headerIcon(_ name: String) -> some View {
        Image(name).font(.footnote).foregroundStyle(ZerosColor.secondary)
            .frame(width: 44, height: 36).contentShape(.rect)
    }
}

/// A table. Two columns wrap to fit the screen. A wider table that fits does too; one that doesn't scrolls sideways
/// in its own box, fading at the edge it continues past, with a glass button that opens it full screen.
private struct MarkdownTable: View {
    let rows: [[AttributedString]]
    @State private var edges = SidewaysEdges()
    @State private var expanded = false

    private var columns: Int { rows.map(\.count).max() ?? 0 }

    var body: some View {
        Group {
            if columns <= 2 {
                TableGrid(rows: rows, wraps: true)
            } else {
                ViewThatFits(in: .horizontal) {
                    TableGrid(rows: rows, wraps: false)
                    SidewaysScroll(edges: $edges) { TableGrid(rows: rows, wraps: false) }
                        .overlay(alignment: .topTrailing) {
                            if edges.overflows {
                                Button { expanded = true } label: {
                                    Image("lucide-maximize-2").font(.footnote).foregroundStyle(ZerosColor.ink)
                                        .frame(width: 32, height: 32)
                                        .glassEffect(.regular.interactive(), in: .circle)
                                        .frame(width: 44, height: 44).contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Expand table")
                            }
                        }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 12))
        .clipShape(.rect(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color("border2")) }
        .fullScreenCover(isPresented: $expanded) {
            ExpandedView(title: String(localized: "Table")) {
                TableGrid(rows: rows, wraps: false)
                    .background(ZerosColor.surface, in: .rect(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color("border2")) }
            }
        }
    }
}

/// The cells of a table, a header row over the rest. Wrapping cells share the width; the last column takes what is
/// left, so the table fills its box.
private struct TableGrid: View {
    let rows: [[AttributedString]]
    let wraps: Bool

    var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(rows.indices, id: \.self) { row in
                GridRow {
                    ForEach(rows[row].indices, id: \.self) { column in
                        let cell = Text(TranscriptMarkdown.styled(rows[row][column]))
                            .fixedSize(horizontal: !wraps, vertical: true)
                            .padding(.horizontal, 14).padding(.vertical, 10)
                            .frame(minHeight: 44)
                            .frame(maxWidth: column == rows[row].count - 1 ? .infinity : nil, alignment: .leading)
                        // Header labels are small, so as selectable text the audit counts them as
                        // targets under 44 pt. The rows below stay selectable.
                        if row == 0 {
                            cell.font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.secondary)
                                .textSelection(.disabled).accessibilityAddTraits(.isHeader)
                        } else {
                            cell.font(.body).foregroundStyle(ZerosColor.ink)
                        }
                    }
                }
                if row < rows.count - 1 { Divider().overlay(Color("border2")).gridCellUnsizedAxes(.horizontal) }
            }
        }
    }
}

/// Whether content scrolled sideways runs past its box, and whether it has been scrolled to its end.
private nonisolated struct SidewaysEdges: Equatable {
    var overflows = false
    var atEnd = false
}

/// Code or a table wider than its box: it scrolls sideways inside the box, never past the screen edge, and fades at
/// the edge it continues past until it is scrolled to its end.
private struct SidewaysScroll<Content: View>: View {
    @Binding var edges: SidewaysEdges
    let content: Content

    init(edges: Binding<SidewaysEdges>, @ViewBuilder content: () -> Content) {
        _edges = edges
        self.content = content()
    }

    var body: some View {
        ScrollView(.horizontal) { content }
            .scrollIndicators(.hidden)
            .onScrollGeometryChange(for: SidewaysEdges.self) { geometry in
                let overflow = geometry.contentSize.width - geometry.containerSize.width
                return SidewaysEdges(overflows: overflow > 1, atEnd: geometry.contentOffset.x >= overflow - 1)
            } action: { _, new in
                edges = new
            }
            .mask {
                HStack(spacing: 0) {
                    Rectangle()
                    LinearGradient(colors: [.black, edges.overflows && !edges.atEnd ? .clear : .black],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: 32)
                }
            }
    }
}

/// Wide code or a table on a screen of its own: it scrolls both ways and zooms with a pinch, up to four times its
/// size. A double tap zooms in, or back out.
private struct ExpandedView<Content: View>: View {
    let title: String
    let content: Content
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1
    @State private var settled: CGFloat = 1
    @State private var size: CGSize = .zero

    init(title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        NavigationStack {
            ScrollView([.horizontal, .vertical]) {
                content
                    .fixedSize()
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
                    .scaleEffect(scale, anchor: .topLeading)
                    .frame(width: size.width * scale, height: size.height * scale, alignment: .topLeading)
                    .padding(16)
                    .onTapGesture(count: 2) { zoom(to: scale > 1 ? 1 : 2) }
            }
            .simultaneousGesture(MagnifyGesture()
                .onChanged { value in scale = Self.clamped(settled * value.magnification) }
                .onEnded { _ in settled = scale })
            .accessibilityZoomAction { action in
                zoom(to: action.direction == .zoomIn ? scale * 1.5 : scale / 1.5)
            }
            .background(ZerosColor.canvas)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .tint(ZerosColor.ink)
    }

    private func zoom(to value: CGFloat) {
        scale = Self.clamped(value)
        settled = scale
    }

    private static func clamped(_ value: CGFloat) -> CGFloat { min(max(value, 1), 4) }
}
