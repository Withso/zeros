import SwiftUI

/// An agent's text as it is read.
struct SessionMarkdown: View {
    let blocks: [SessionBlock]
    let model: SessionModel
    /// Its last words come in softly while they are written.
    var isWriting = false

    var body: some View {
        SessionBlocks(blocks: isWriting ? SessionWritingEnd.tidied(blocks) : blocks, model: model, isWriting: isWriting)
            .tint(Color("accent-text"))
            .environment(\.openURL, OpenURLAction { url in
                if let file = SessionFileReference(url: url) {
                    model.open(file: file.path, line: file.line)
                    return .handled
                }
                return ["http", "https"].contains(url.scheme?.lowercased() ?? "") && url.host() != nil ? .systemAction : .discarded
            })
    }
}

/// Blocks under each other: a whole text, a quote or an item of a list.
struct SessionBlocks: View {
    let blocks: [SessionBlock]
    let model: SessionModel
    var color = ZerosColor.ink
    var isWriting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(blocks.indices, id: \.self) { index in
                SessionBlockView(block: blocks[index], title: title(before: index), model: model, color: color,
                                 isWriting: isWriting && index == blocks.count - 1)
            }
        }
    }

    /// A table opens under the name of the heading it stands under.
    private func title(before index: Int) -> String? {
        guard case .table = blocks[index] else { return nil }
        return blocks[..<index].lazy.reversed().compactMap { block -> String? in
            if case .heading(_, let text) = block { String(text.characters) } else { nil }
        }.first
    }
}

private struct SessionBlockView: View {
    let block: SessionBlock
    let title: String?
    let model: SessionModel
    let color: Color
    let isWriting: Bool

    var body: some View {
        switch block {
        case .text(let text):
            SessionText(text, color: color, isWriting: isWriting)
        case .heading(let level, let text):
            SessionText(text, style: level < 3 ? .title : .subtitle, color: color, isWriting: isWriting)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .list(let items):
            SessionList(items: items, model: model, color: color, isWriting: isWriting)
        case .quote(let blocks):
            SessionBlocks(blocks: blocks, model: model, color: ZerosColor.secondary, isWriting: isWriting)
                .padding(.leading, 17).padding(.vertical, 2)
                .overlay(alignment: .leading) { Color("bg5").frame(width: 3).accessibilityHidden(true) }
        case .code(let code, let language):
            SessionCodeBlock(code: code, language: language)
        case .table(let rows):
            SessionTable(rows: rows, title: title)
        case .picture(let picture):
            SessionPictureView(picture: picture, model: model)
        case .chart(let chart):
            SessionChartCard(chart: chart)
        case .page(let page):
            SessionPageRow(page: page) { model.open(page: page) }
        case .divider:
            SessionHairline().padding(.vertical, 4)
        }
    }
}
