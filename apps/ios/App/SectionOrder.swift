import SwiftUI

/// Home's sections to put in order or hide, as on the board: drag one by its grip, tap it to hide it or to show it again.
struct SectionOrder: View {
    let store: WorkspaceStore
    /// Names the Recency sections, as in the list.
    let today: Date
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @GestureState(resetTransaction: Transaction(animation: .snappy(duration: 0.25))) private var drag: Drag?
    @ScaledMetric(relativeTo: .body) private var height = 56.0

    private struct Drag: Equatable {
        let from: Int
        let by: CGFloat
    }

    var body: some View {
        let sections = store.arrangement(now: today)
        // Archived always stays last.
        let keys = sections.map(\.key).filter { $0 != .archived }
        ScrollView {
            VStack(spacing: 0) {
                ForEach(Array(sections.enumerated()), id: \.element.key) { index, section in
                    row(section.key, count: section.count, at: index, of: keys)
                        .offset(y: offset(of: index, among: keys.count))
                        .zIndex(drag?.from == index ? 1 : 0)
                }
            }
            .padding(.top, 6)
            .transaction { if reduceMotion { $0.animation = nil } }
        }
        .background(ZerosColor.canvas)
        .sensoryFeedback(.selection, trigger: drag.map { target($0, among: keys.count) }) { $0 != nil && $1 != nil }
    }

    private func row(_ key: RowGroupKey, count: Int?, at index: Int, of keys: [RowGroupKey]) -> some View {
        let hidden = store.view.hides(key), moves = key != .archived
        return HStack(spacing: 0) {
            Image("lucide-grip-vertical").boardFont(18, relativeTo: .body).foregroundStyle(ZerosColor.quiet)
                .frame(maxHeight: .infinity)
                .padding(.leading, 14).padding(.trailing, 12)
                .contentShape(.rect)
                .highPriorityGesture(DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($drag) { value, drag, _ in drag = Drag(from: index, by: value.translation.height) }
                    .onEnded { move(keys, from: index, to: target(Drag(from: index, by: $0.translation.height), among: keys.count)) })
                .opacity(moves ? 1 : 0)
                .allowsHitTesting(moves)
                .accessibilityHidden(true)
            Button { store.change { $0.hide(key, !hidden) } } label: {
                HStack(spacing: 12) {
                    if let repository = key.repository { RepositoryLogo(repository: repository) }
                    Text(verbatim: key.title).font(.body).foregroundStyle(ZerosColor.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    if let count {
                        Text(count.formatted()).font(.subheadline).monospacedDigit().foregroundStyle(ZerosColor.quiet)
                    }
                    Image(hidden ? "lucide-eye-off" : "lucide-eye").boardFont(19, relativeTo: .body)
                        .foregroundStyle(ZerosColor.secondary)
                        .frame(minWidth: 30, alignment: .trailing)
                }
                .padding(.trailing, 20)
                .frame(maxHeight: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: key.title))
            .accessibilityValue(hidden ? Text("Hidden") : Text("Shown"))
            .accessibilityIdentifier("section-" + key.id)
            .accessibilityActions {
                if moves, index > 0 { Button("Move up") { move(keys, from: index, to: index - 1) } }
                if moves, index < keys.count - 1 { Button("Move down") { move(keys, from: index, to: index + 1) } }
            }
        }
        .opacity(hidden ? 0.5 : 1)
        .frame(height: height)
    }

    /// The place a dragged row would take.
    private func target(_ drag: Drag, among count: Int) -> Int {
        min(max(drag.from + Int((drag.by / height).rounded()), 0), count - 1)
    }

    /// The dragged row follows the finger, within the list; the rows it passes make room.
    private func offset(of index: Int, among count: Int) -> CGFloat {
        guard let drag else { return 0 }
        let target = target(drag, among: count)
        if index == drag.from {
            return min(max(drag.by, -height * CGFloat(drag.from)), height * CGFloat(count - 1 - drag.from))
        }
        if index > drag.from, index <= target { return -height }
        if index < drag.from, index >= target { return height }
        return 0
    }

    private func move(_ keys: [RowGroupKey], from: Int, to: Int) {
        guard from != to else { return }
        var next = keys
        next.insert(next.remove(at: from), at: to)
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { store.change { $0.arrange(next) } }
    }
}
