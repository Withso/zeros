import SwiftUI
import ZerosCore

/// Recorded files use the same current diff and sleep checks as the workspace list.
struct SessionTurnChanges: View {
    let totals: SessionTurnFiles
    private var changes: [TurnChange] { totals.files }
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(spacing: 0) {
            head
            ForEach(changes, id: \.path) { change in
                let name = totals.name(change)
                Button {
                    model.over = SessionDestination(id: "changes-file-" + change.path) {
                        AnyView(SessionFileSheet(model: model, path: change.path))
                    }
                } label: { row(change, name: name).contentShape(.rect) }
                .accessibilityLabel(Text(verbatim: SessionChangeWords.spoken(change.changed, as: name)))
                .accessibilityIdentifier("turn-change")
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("turn-changes")
    }

    /// The counts go under the words at the largest text sizes.
    private var line: AnyLayout {
        typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 10))
    }

    private var head: some View {
        let title = SessionPullRequestFace.changes(changes.count).words
        return line {
            Text(verbatim: title).boardFont(15, weight: .medium)
                .foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            SessionLineCounts(added: totals.added, removed: totals.removed).accessibilityHidden(true)
        }
        .padding(.vertical, 6)
        .frame(minHeight: 42)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: totals.spoken(as: title)))
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("turn-changes-head")
    }

    private func row(_ change: TurnChange, name: String) -> some View {
        HStack(spacing: 10) {
            Text(verbatim: SessionChangeWords.letter(change.changed.kind)).boardFont(12, design: .monospaced, relativeTo: .caption)
                .foregroundStyle(change.changed.tone).frame(minWidth: 14)
            line {
                // Whole at the largest sizes, as in the list of changes.
                Text(verbatim: name).font(.body).foregroundStyle(ZerosColor.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1).truncationMode(.middle)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if change.hasLineCounts { SessionLineCounts(added: change.added, removed: change.removed) }
            }
        }
        .padding(.vertical, 6)
        .frame(minHeight: 48)
    }
}

nonisolated extension TurnChange {
    /// As the list of changes names it, for its letter and for VoiceOver.
    var changed: ChangedFile {
        ChangedFile(repositoryPath: path, oldPath: oldPath, kind: kind, additions: hasLineCounts ? added : nil, deletions: hasLineCounts ? removed : nil)
    }
}

extension SessionModel {
    var turnChanges: [String: SessionTurnFiles] { canWrite && !isWorking ? chat.page?.changes ?? [:] : [:] }
}
