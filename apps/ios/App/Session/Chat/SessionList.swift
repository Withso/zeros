import SwiftUI

/// A list: each item's marker in a column of its own, so that its words hang under each other.
struct SessionList: View {
    let items: [SessionBlock.Item]
    let model: SessionModel
    let color: Color
    var isWriting = false

    var body: some View {
        // Files fill their line, so they need a little more air between two.
        VStack(alignment: .leading, spacing: items.contains(where: \.hasFile) ? 6 : 4) {
            ForEach(items.indices, id: \.self) { index in
                SessionListItem(item: items[index], widest: widest(like: items[index]), model: model, color: color,
                                isWriting: isWriting && index == items.count - 1)
            }
        }
    }

    /// The longest marker as deep in the list, which sets the column, so that "9." and "10." end under each other.
    private func widest(like item: SessionBlock.Item) -> String {
        items.lazy.filter { $0.depth == item.depth }.map(\.marker).max { $0.count < $1.count } ?? item.marker
    }
}

private struct SessionListItem: View {
    let item: SessionBlock.Item
    let widest: String
    let model: SessionModel
    let color: Color
    let isWriting: Bool

    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var hundred: CGFloat = 100

    /// The frames' column of 18 points. At the largest sizes the words need the room more than the markers.
    private var column: CGFloat { min(18 * hundred / 100, 32) }
    private var inset: CGFloat { CGFloat(min(item.depth, 5)) * (typeSize.isAccessibilitySize ? 16 : column + 10) }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            marker
            SessionBlocks(blocks: item.blocks, model: model, color: item.checked == true ? ZerosColor.quiet : color, isWriting: isWriting)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, inset)
        // One stop for VoiceOver; one with links keeps them as links.
        .accessibilityElement(children: item.hasLink ? .contain : .combine)
    }

    @ViewBuilder private var marker: some View {
        if let checked = item.checked {
            Image(checked ? "lucide-square-check" : "lucide-square")
                .font(.system(size: 16 * hundred / 100))
                .foregroundStyle(checked ? ZerosColor.secondary : ZerosColor.quiet)
                .frame(minWidth: column - 1)
                .accessibilityLabel(checked ? Text("Done") : Text("Not done"))
        } else {
            let isNumber = item.marker != "•" && !item.marker.isEmpty
            ZStack(alignment: isNumber ? .trailing : .center) {
                Text(verbatim: widest).hidden()
                Text(verbatim: item.marker).foregroundStyle(isNumber ? ZerosColor.secondary : color)
            }
            .font(.body).monospacedDigit()
            .frame(minWidth: column, alignment: isNumber ? .trailing : .center)
            .fixedSize()
            // A bullet says nothing that VoiceOver needs.
            .accessibilityHidden(!isNumber)
        }
    }
}

private nonisolated extension SessionBlock.Item {
    var links: [URL] {
        blocks.flatMap { block -> [URL] in
            if case .text(let text) = block { text.runs.compactMap(\.link) } else { [] }
        }
    }
    var hasLink: Bool { !links.isEmpty }
    var hasFile: Bool { links.contains { SessionFileReference(url: $0) != nil } }
}
