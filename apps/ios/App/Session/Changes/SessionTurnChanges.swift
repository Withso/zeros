import SwiftUI
import ZerosCore

/// Recorded files use the same current diff and sleep checks as the workspace list.
struct SessionTurnChanges: View {
    let totals: SessionTurnFiles
    private var changes: [TurnChange] { totals.files }
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    /// How many files stand here themselves.
    nonisolated static let shown = 3

    var body: some View {
        VStack(spacing: 0) {
            head
            SessionHairline()
            ForEach(Array(changes.prefix(Self.shown).enumerated()), id: \.element.path) { index, change in
                if index > 0 { SessionHairline().opacity(0.5) }
                let name = changes.contains { $0.path != change.path && $0.file == change.file } ? change.path : change.file
                Button {
                    model.over = SessionDestination(id: "changes-file") { AnyView(SessionFileSheet(model: model, path: change.path)) }
                } label: { row(change, name: name).contentShape(.rect) }
                .accessibilityLabel(Text(verbatim: SessionChangeWords.spoken(change.changed, as: name)))
                .accessibilityIdentifier("turn-change")
            }
            if changes.count > Self.shown {
                SessionHairline().opacity(0.5)
                Button {
                    model.over = SessionDestination(id: "changes") { AnyView(SessionChangesSheet(model: model)) }
                } label: { more.contentShape(.rect) }
                .accessibilityHint("Shows all changed files")
                .accessibilityIdentifier("turn-changes-more")
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 14).padding(.vertical, 4)
        .background(ZerosColor.surface, in: shape)
        .overlay { shape.strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("turn-changes")
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 20, style: .continuous) }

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
                Text(verbatim: name).boardFont(15).foregroundStyle(ZerosColor.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if change.hasLineCounts { SessionLineCounts(added: change.added, removed: change.removed) }
            }
        }
        .padding(.vertical, 6)
        .frame(minHeight: 44)
    }

    private var more: some View {
        HStack(spacing: 10) {
            Text("\(changes.count - Self.shown) more").boardFont(15)
                .frame(maxWidth: .infinity, alignment: .leading)
            Image("lucide-chevron-right").boardFont(12, relativeTo: .footnote).accessibilityHidden(true)
        }
        .foregroundStyle(ZerosColor.secondary)
        .padding(.vertical, 6)
        .frame(minHeight: 44)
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
