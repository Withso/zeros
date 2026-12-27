import SwiftUI

/// The opened queue card's messages, in Apple's own list.
///
/// Reordering is the list's `onMove` without an edit mode. The list then picks a row up as Reminders does: hold it still
/// and its menu opens, move the finger and the row comes along instead, so the two never ask for the same hold. An edit
/// mode would take the swipe away and put Apple's grip at the right edge, and `draggable` with `dropDestination` would
/// copy a message instead of making room for it.
struct SessionQueueList: View {
    let messages: [SessionQueuedMessage]
    let act: (SessionQueueRowAction) -> Void
    /// As high as its rows are, once the list has measured them.
    @State private var height: CGFloat?
    /// How often you moved a message, for the tap you feel.
    @State private var moves = 0
    @ScaledMetric(relativeTo: .callout) private var row: CGFloat = 44

    var body: some View {
        List {
            ForEach(messages) { message in
                SessionQueueRow(message: message, messages: messages, act: act)
                    .moveDisabled(!message.movable)
            }
            .onMove(perform: move)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .contentMargins(.vertical, 0, for: .scrollContent)
        .scrollBounceBehavior(.basedOnSize)
        .environment(\.defaultMinListRowHeight, 44)
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, measured in
            if measured > 0 { height = measured }
        }
        // Half a row more than five shows that there are others below.
        .frame(height: min(height ?? row * CGFloat(messages.count), row * 5.5))
        .sensoryFeedback(.selection, trigger: moves)
    }

    private func move(_ from: IndexSet, _ offset: Int) {
        guard let index = from.first, let action = messages.move(from: index, to: offset) else { return }
        moves += 1
        act(action)
    }
}

private struct SessionQueueRow: View {
    let message: SessionQueuedMessage
    let messages: [SessionQueuedMessage]
    let act: (SessionQueueRowAction) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        content
            // Between two rows, by place: Apple's own line goes along with a row that you move.
            .overlay(alignment: .top) {
                if message.id != messages.first?.id { Rectangle().fill(ZerosColor.ink.opacity(0.08)).frame(height: 0.5) }
            }
            .contentShape(.rect)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("queued-" + message.id)
            .accessibilityActions { steps }
            .contextMenu { SessionQueueMenu(message: message, act: act) }
            .swipeActions(edge: .trailing) {
                if message.canDelete {
                    Button("Delete", systemImage: "trash", role: .destructive) { act(.delete(message.id)) }
                }
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }

    private var content: some View {
        HStack(spacing: 10) {
            // The one the server has keeps the column free, so that all words start at the same place.
            if messages.contains(where: \.movable) {
                Image("lucide-grip-horizontal").font(.callout).foregroundStyle(ZerosColor.quiet)
                    .opacity(message.movable ? 1 : 0)
                    .accessibilityHidden(true)
            }
            Text(verbatim: message.words).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.secondary)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
    }

    @ViewBuilder private var steps: some View {
        if let up = messages.step(message.id, up: true) { Button("Move up") { act(up) } }
        if let down = messages.step(message.id, up: false) { Button("Move down") { act(down) } }
    }
}

/// What holding a waiting message offers. What can't be done with this one isn't there.
struct SessionQueueMenu: View {
    let message: SessionQueuedMessage
    let act: (SessionQueueRowAction) -> Void

    var body: some View {
        if message.canSendNow {
            Button { act(.sendNow(message.id)) } label: { Label("Send now", image: "lucide-circle-arrow-up") }
        }
        if message.canChange {
            Button { act(.edit(message.id)) } label: { Label("Edit", image: "lucide-pencil") }
        }
        if message.canGoFirst {
            Button { act(.top(message.id)) } label: { Label("Move to the top", image: "lucide-arrow-up") }
        }
        if !message.text.isEmpty {
            Button { act(.copy(message.id)) } label: { Label("Copy", image: "lucide-copy") }
        }
        if message.canDelete {
            Divider()
            Button(role: .destructive) { act(.delete(message.id)) } label: { Label("Delete", image: "lucide-trash-2") }
        }
    }
}
