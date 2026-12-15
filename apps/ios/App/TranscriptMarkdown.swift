import SwiftUI
import ZerosCore

actor TranscriptMarkdownCache {
    private final class Cached: NSObject {
        let source: String
        let blocks: [MarkdownBlock]
        init(_ source: String, _ blocks: [MarkdownBlock]) { self.source = source; self.blocks = blocks }
    }
    private let entries = NSCache<NSString, Cached>()

    init() {
        entries.countLimit = 128
        entries.totalCostLimit = 2 * 1024 * 1024
    }

    func prepare(_ read: ChatCacheRead) -> TranscriptPage {
        TranscriptPage(read: read, markdown: blocks)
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

struct TranscriptMarkdown: View {
    let blocks: [MarkdownBlock]
    var copy: (String) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(blocks.indices, id: \.self) { index in
                switch blocks[index] {
                case .prose(let text):
                    Text(Self.styled(text)).font(.body).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                case let .heading(level, text):
                    Text(Self.styled(text)).font(level == 1 ? .title2.bold() : level == 2 ? .title3.weight(.semibold) : .headline)
                        .foregroundStyle(ZerosColor.ink).fixedSize(horizontal: false, vertical: true)
                        .padding(.top, index == 0 ? 0 : 4)
                        .accessibilityAddTraits(.isHeader)
                case let .code(text, language):
                    CodeBlock(text: text.last == "\n" ? String(text.dropLast()) : text, language: language, copy: copy)
                case .table(let rows):
                    ScrollView(.horizontal) {
                        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                            ForEach(rows.indices, id: \.self) { row in
                                GridRow {
                                    ForEach(rows[row].indices, id: \.self) { column in
                                        let cell = Text(Self.styled(rows[row][column]))
                                            .padding(.horizontal, 14).padding(.vertical, 10)
                                            .frame(minHeight: 44)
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
                    .scrollIndicators(.hidden)
                    .background(ZerosColor.surface, in: .rect(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color("border2")) }
                }
            }
        }
        // Long-press opens the message menu (Copy, Copy as Markdown, Select text, Share), not a text selection.
        .tint(Color("accent-text"))
        .environment(\.openURL, OpenURLAction { url in
            ["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil ? .systemAction : .discarded
        })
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

/// A fenced code block: its language and a Copy button above Geist Mono that scrolls sideways, never wraps.
private struct CodeBlock: View {
    let text: String
    let language: String?
    let copy: (String) -> Void
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(verbatim: language ?? "code").font(ZerosType.codeLabel).foregroundStyle(ZerosColor.secondary)
                    .textSelection(.disabled).accessibilityHidden(true)
                Spacer()
                Button {
                    copy(text)
                    copied = true
                } label: {
                    Image(copied ? "lucide-check" : "lucide-copy").font(.footnote).foregroundStyle(ZerosColor.secondary)
                        .frame(width: 44, height: 36).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, 14)
            Divider().overlay(Color("border2"))
            ScrollView(.horizontal) {
                Text(verbatim: text).font(ZerosType.code).foregroundStyle(ZerosColor.ink)
                    .lineSpacing(4).padding(14).frame(minHeight: 44)
            }
            .scrollIndicators(.hidden)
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
    }
}
