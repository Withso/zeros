import SwiftUI
import ZerosCore

/// The files the agent's last turn changed, between its answer and the answer's buttons. A tap opens a file's lines, and
/// the last row everything the workspace changed.
struct SessionTurnChanges: View {
    let changes: [TurnChange]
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
                Button { model.showChanges(file: change.path) } label: { row(change, name: name).contentShape(.rect) }
                    .accessibilityLabel(Text(verbatim: SessionChangeWords.spoken(change.changed, as: name)))
                    .accessibilityIdentifier("turn-change")
            }
            if changes.count > Self.shown {
                SessionHairline().opacity(0.5)
                Button { model.showChanges() } label: { more.contentShape(.rect) }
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
        line {
            Text(verbatim: SessionPullRequestFace.changes(changes.count).words).boardFont(15, weight: .medium)
                .foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            SessionLineCounts(added: changes.reduce(0) { $0 + $1.added }, removed: changes.reduce(0) { $0 + $1.removed })
        }
        .padding(.vertical, 6)
        .frame(minHeight: 42)
        .accessibilityElement(children: .combine)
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
                SessionLineCounts(added: change.added, removed: change.removed)
            }
        }
        .padding(.vertical, 6)
        .frame(minHeight: 40)
    }

    private var more: some View {
        HStack(spacing: 10) {
            Text("\(changes.count - Self.shown) more").boardFont(15)
                .frame(maxWidth: .infinity, alignment: .leading)
            Image("lucide-chevron-right").boardFont(12, relativeTo: .footnote).accessibilityHidden(true)
        }
        .foregroundStyle(ZerosColor.secondary)
        .padding(.vertical, 6)
        .frame(minHeight: 40)
    }
}

nonisolated extension TurnChange {
    /// As the list of changes names it, for its letter and for VoiceOver.
    var changed: ChangedFile {
        ChangedFile(repositoryPath: path, oldPath: oldPath, kind: kind, additions: added, deletions: removed)
    }
}

extension SessionModel {
    /// What the last turn changed. Nothing while the agent works: the files still change.
    var turnChanges: [TurnChange] { canWrite && !isWorking ? chat.page?.changes ?? page?.changes ?? [] : [] }
}
