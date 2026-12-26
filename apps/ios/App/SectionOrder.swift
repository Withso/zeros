import SwiftUI

/// Home's sections in a list of their own, from the View menu: moved by Apple's grips and hidden with a tap. Kept for the
/// account at once; Home shows them this way after Done.
struct SectionOrder: View {
    let store: WorkspaceStore
    /// Names the Recency sections, as in the list.
    let today: Date
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let sections = store.arrangement(now: today)
        // Archived always stays last.
        let keys = sections.map(\.key).filter { $0 != .archived }
        let counts = Dictionary(uniqueKeysWithValues: sections.map { ($0.key, $0.count) })
        List {
            ForEach(keys, id: \.self) { row($0, count: counts[$0] ?? nil) }
                .onMove { from, to in
                    var next = keys
                    next.move(fromOffsets: from, toOffset: to)
                    store.change { $0.arrange(next) }
                }
            if sections.count > keys.count { row(.archived, count: nil) }
        }
        .environment(\.editMode, .constant(.active))
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
    }

    private func row(_ key: RowGroupKey, count: Int?) -> some View {
        let hidden = store.view.hides(key)
        return Button { store.change { $0.hide(key, !hidden) } } label: {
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
            .opacity(hidden ? 0.5 : 1)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: key.title))
        .accessibilityValue(hidden ? Text("Hidden") : Text("Shown"))
        .accessibilityIdentifier("section-" + key.id)
        .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 12))
        .listRowSeparator(.hidden)
        .listRowBackground(ZerosColor.canvas)
    }
}
