import SwiftUI
import ZerosCore

/// The list above the field while you type behind "@", "/" or "#". The best match is the lowest, next to your thumb,
/// and the list grows upwards from there.
struct ComposerListCard: View {
    let picking: ComposerPicking
    var model: SessionModel? = nil
    let choose: (ComposerPicking.Row) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @ScaledMetric(relativeTo: .callout) private var line: CGFloat = 22
    private var rowHeight: CGFloat { max(ComposerSize.touch, line.rounded(.up)) }

    var body: some View {
        VStack(spacing: 0) {
            if picking.asleep, let model {
                ComposerAsleepLine(model: model)
            } else if picking.skillsFailed && !picking.rows.isEmpty {
                retryLine
            }
            if !picking.asleep || !picking.rows.isEmpty {
                UpToHeight(limit: rowHeight * (picking.list == .commands ? 3 : 4)) { scroller }
            }
        }
        .padding(.vertical, 6)
        .modifier(ComposerInlineGlass(corner: ComposerSize.cardCorner))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: picking.rows.count)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer-list")
        .onChange(of: spoken, initial: true) { _, now in
            if let now { AccessibilityNotification.Announcement(now).post() }
        }
    }

    private var scroller: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) { content }
            }
            .defaultScrollAnchor(.bottom)
            .scrollBounceBehavior(.basedOnSize)
            // The chat behind it may put the keyboard away when it scrolls. This must not: you are typing.
            .scrollDismissesKeyboard(.never)
            .onChange(of: picking.selected?.id) { _, id in
                if let id { proxy.scrollTo(id) }
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch picking.state {
        case .loading:
            ComposerListResting().accessibilityLabel(loading)
        case .rows(let rows):
            let selected = picking.selected?.id
            ForEach(rows) { row in
                ComposerListRow(row: row, isSelected: row.id == selected, inlineHeight: rowHeight) { choose(row) }
            }
        case .empty:
            listLine(nothing).padding(.horizontal, 16).frame(minHeight: 44)
        case .failed: retryLine
        }
    }

    private var retryLine: some View {
        HStack(spacing: 12) {
            listLine(failure)
            listButton("Try again") { picking.retry() }.accessibilityIdentifier("composer-list-retry")
        }
        .padding(.leading, 16).padding(.trailing, 7).frame(minHeight: 48)
    }

    // MARK: Words

    /// What VoiceOver says when the list opens, and when typing changes how much is in it.
    private var spoken: String? {
        switch picking.state {
        case .loading: nil
        case .rows(let rows): String(AttributedString(localized: "^[\(rows.count) match](inflect: true)").characters)
        case .empty: picking.asleep ? String(localized: "The workspace is asleep") : nothing
        case .failed: failure
        }
    }

    private var loading: LocalizedStringKey {
        switch picking.list {
        case .files: "Loading files"
        case .commands: "Loading commands"
        case .pullRequests: "Loading pull requests"
        }
    }

    private var nothing: String {
        picking.list == .commands ? String(localized: "No commands match") : String(localized: "No matches")
    }

    private var failure: String {
        switch picking.list {
        case .files: String(localized: "Couldn’t load files")
        case .commands: String(localized: "Couldn’t load skills")
        case .pullRequests: String(localized: "Couldn’t load pull requests")
        }
    }
}

struct ComposerListRow: View {
    let row: ComposerPicking.Row
    let isSelected: Bool
    var inlineHeight: CGFloat? = nil
    let choose: () -> Void
    @ScaledMetric(relativeTo: .callout) private var column = 20.0
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 12) {
                icon.frame(width: column).accessibilityHidden(true)
                if inlineHeight != nil {
                    inlineLabel
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        title
                        if let detail {
                            Text(verbatim: detail).font(.footnote).foregroundStyle(ZerosColor.quiet)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .lineLimit(1)
            .padding(.horizontal, inlineHeight == nil ? 14 : 16)
            .frame(minHeight: inlineHeight ?? (detail == nil ? ComposerSize.touch : 50))
            .background(ZerosColor.ink.opacity(isSelected ? 0.08 : 0))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("composer-list-row")
    }

    private var title: some View {
        Text(verbatim: name).font(.callout).foregroundStyle(ZerosColor.ink)
    }

    private var trailing: Text? {
        if case .pullRequest(let pull) = row { return Text(LocalizedStringKey(pull.state.word)) }
        return detail.map { Text(verbatim: $0) }
    }

    private var isPullRequest: Bool {
        if case .pullRequest = row { true } else { false }
    }

    private var inlineLabel: some View {
        let suffix = trailing
        return HStack(spacing: 12) {
            ViewThatFits(in: .horizontal) {
                title.fixedSize()
                ScrollView(.horizontal) { title.fixedSize() }
                    .scrollIndicators(.hidden)
            }
            .frame(maxWidth: isPullRequest ? .infinity : nil, alignment: .leading)
            .layoutPriority(1)
            if let suffix {
                let label = suffix.boardFont(14).foregroundStyle(ZerosColor.quiet)
                if isPullRequest {
                    label.fixedSize().layoutPriority(2)
                } else if !typeSize.isAccessibilitySize {
                    // At the largest sizes two letters of it would take the name's room.
                    label.frame(minWidth: 48, maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(suffix.map { Text("\(Text(verbatim: name + ", "))\($0)") } ?? Text(verbatim: name))
    }

    private var name: String {
        switch row {
        case .path(let path): path.pill.label
        case .command(let command): command.kind == .skill ? command.name : "/" + command.name
        case .pullRequest(let pullRequest): "#\(pullRequest.number) \(pullRequest.title)"
        }
    }

    private var detail: String? {
        switch row {
        case .path(let path): path.folder
        case .command(let command) where command.kind == .command && command.name == "compact":
            String(localized: "Make room in a long chat")
        case .command(let command) where command.kind == .command && command.name == "context":
            String(localized: "What fills the model’s memory")
        case .command(let command): command.description.isEmpty ? nil : command.description
        case .pullRequest: nil
        }
    }

    @ViewBuilder private var icon: some View {
        switch row {
        case .path(let path) where path.entry.kind == .folder: symbol("lucide-folder")
        case .path(let path): ComposerFileMark(name: path.pill.label)
        case .command(let command): symbol(command.kind == .skill ? "lucide-book" : "lucide-square-terminal")
        case .pullRequest(let pullRequest): symbol("lucide-git-pull-request", pullRequest.state.tone)
        }
    }

    private func symbol(_ name: String, _ tone: Color = ZerosColor.secondary) -> some View {
        Image(name).boardFont(17, relativeTo: .callout).foregroundStyle(tone)
    }
}

private extension RepositoryPullRequest.State {
    var tone: Color {
        switch self {
        case .open: ZerosColor.secondary
        case .draft: ZerosColor.quiet
        case .merged: Color("violet-text")
        case .closed: Color("red-text")
        }
    }
}

/// The small square before a file's name: its kind's letter in the kind's colour, or a sheet of paper for the others.
private struct ComposerFileMark: View {
    let name: String
    @ScaledMetric(relativeTo: .callout) private var side = 18.0

    var body: some View {
        if let (letter, tone) = kind {
            Text(verbatim: letter).font(.system(size: side * 0.64, weight: .bold)).foregroundStyle(tone)
                .frame(width: side, height: side)
                .background(tone.opacity(0.13), in: .rect(cornerRadius: side * 0.22))
        } else {
            Image("lucide-file-text").boardFont(17, relativeTo: .callout).foregroundStyle(ZerosColor.secondary)
        }
    }

    private var kind: (String, Color)? {
        switch name.split(separator: ".").last?.lowercased() {
        case "swift": ("S", Color("orange-text"))
        case "ts", "tsx": ("T", Color("accent-text"))
        case "json": ("{}", Color("yellow-text"))
        case "md": ("M", ZerosColor.secondary)
        case "yml", "yaml": ("Y", Color("red-text"))
        case "css": ("#", Color("violet-text"))
        default: nil
        }
    }
}

/// Grey lines where the rows will be, with a light passing over them.
private struct ComposerListResting: View {
    private static let widths: [(name: CGFloat, detail: CGFloat)] = [(94, 128), (76, 108), (106, 120)]

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Self.widths.indices, id: \.self) { index in
                let widths = Self.widths[index]
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 6).frame(width: 20, height: 20)
                    RoundedRectangle(cornerRadius: 5).frame(maxWidth: widths.name).frame(height: 10)
                    Spacer(minLength: 0)
                    RoundedRectangle(cornerRadius: 4).frame(maxWidth: widths.detail).frame(height: 8).opacity(0.7)
                }
                .padding(.horizontal, 16).frame(height: ComposerSize.touch)
            }
        }
        .modifier(Shimmer(base: ZerosColor.ink.opacity(0.5), still: ZerosColor.ink.opacity(0.5), seconds: 2,
                          path: -0.55...1.55, reach: 1.25))
        .opacity(0.14)
        .accessibilityElement(children: .ignore)
    }
}

/// As high as what is in it, up to a limit. A scroll view alone takes all the height there is.
private nonisolated struct UpToHeight: Layout {
    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let size = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: size.width, height: min(size.height, limit))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

struct ComposerAsleepLine: View {
    let model: SessionModel

    var body: some View {
        HStack(spacing: 12) {
            listLine(String(localized: "The workspace is asleep"))
            if model.canWrite {
                listButton(model.wakeTitle) { Task { _ = await model.wake() } }
                    .disabled(model.work.starting || model.row?.state == .known(.starting))
            }
        }
        .padding(.leading, 16).padding(.trailing, 7).frame(minHeight: 48)
    }
}

private func listLine(_ words: String) -> some View {
    Text(words).font(.callout).foregroundStyle(ZerosColor.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("composer-list-line")
}

private func listButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
    Button(action: action) {
        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(ZerosColor.ink)
            .padding(.horizontal, 18).frame(minHeight: 34)
            .background(ZerosColor.ink.opacity(0.10), in: .capsule)
            .frame(minHeight: ComposerSize.touch).contentShape(.rect)
    }
    .buttonStyle(.plain)
}
