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
        TranscriptPage(read: read, groups: read.snapshot.map { TranscriptGroup.ordered($0, markdown: blocks) } ?? [])
    }

    private func blocks(id: String, source: String) -> [MarkdownBlock] {
        if let cached = entries.object(forKey: id as NSString), cached.source == source { return cached.blocks }
        let parsed = MarkdownBlock.parse(source)
        entries.setObject(Cached(source, parsed), forKey: id as NSString, cost: source.utf8.count)
        return parsed
    }
}

nonisolated enum MarkdownBlock: Equatable, Sendable {
    case prose(AttributedString), code(String), table([[AttributedString]])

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
            if case .codeBlock = chain.first?.kind {
                blocks.append(.code(String(span.characters)))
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

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks.indices, id: \.self) { index in
                switch blocks[index] {
                case .prose(let text):
                    Text(text).font(.body).fixedSize(horizontal: false, vertical: true)
                case .code(let text):
                    ScrollView(.horizontal) {
                        Text(verbatim: text.last == "\n" ? String(text.dropLast()) : text)
                            .font(.system(.callout, design: .monospaced)).foregroundStyle(.primary)
                            .padding(8).frame(minHeight: 44)
                    }
                    .background(.background.secondary, in: .rect(cornerRadius: 8))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: text))
                case .table(let rows):
                    ScrollView(.horizontal) {
                        Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 6) {
                            ForEach(rows.indices, id: \.self) { row in
                                GridRow {
                                    ForEach(rows[row].indices, id: \.self) { column in
                                        Text(rows[row][column]).fontWeight(row == 0 ? .semibold : .regular)
                                    }
                                }
                                if row == 0 { Divider().gridCellUnsizedAxes(.horizontal) }
                            }
                        }.padding(8)
                    }
                    .background(.quaternary, in: .rect(cornerRadius: 8))
                }
            }
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            ["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil ? .systemAction : .discarded
        })
    }
}
