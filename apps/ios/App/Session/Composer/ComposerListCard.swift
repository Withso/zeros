import SwiftUI
import ZerosCore

/// The list above the field while you type behind "@", "/" or "#". The best match is the lowest, next to your thumb,
/// and the list grows upwards from there.
struct ComposerListCard: View {
    let picking: ComposerPicking
    var model: SessionModel? = nil
    let choose: (ComposerPicking.Row) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            if picking.list == .commands { ComposerListTabs(chosen: picking.tab) { picking.tab = $0 } }
            if picking.asleep, let model {
                ComposerAsleepLine(model: model)
            }
            if !picking.asleep || !picking.rows.isEmpty {
                UpToHeight(limit: picking.list == .commands ? 150 : 200) { scroller }
            }
        }
        .padding(.vertical, 6)
        .composerCard()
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
            ForEach(rows) { row in
                ComposerListRow(row: row, isSelected: row.id == picking.selected?.id) { choose(row) }
            }
        case .empty:
            listLine(nothing).padding(.horizontal, 16).frame(minHeight: 44)
        case .failed:
            HStack(spacing: 12) {
                listLine(failure)
                listButton("Try again") { picking.retry() }.accessibilityIdentifier("composer-list-retry")
            }
            .padding(.leading, 16).padding(.trailing, 7).frame(minHeight: 48)
        }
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
        guard picking.list == .commands else { return String(localized: "No matches") }
        return picking.tab == .skills ? String(localized: "No skills match") : String(localized: "No commands match")
    }

    private var failure: String {
        switch picking.list {
        case .files: String(localized: "Couldn’t load files")
        case .commands: picking.tab == .skills ? String(localized: "Couldn’t load skills")
                                               : String(localized: "Couldn’t load commands")
        case .pullRequests: String(localized: "Couldn’t load pull requests")
        }
    }
}

/// One row: what it is, its name, and a quiet second line or a word at its end.
struct ComposerListRow: View {
    let row: ComposerPicking.Row
    let isSelected: Bool
    let choose: () -> Void
    @ScaledMetric(relativeTo: .callout) private var column = 20.0

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 12) {
                icon.frame(width: column).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: name).font(.callout).foregroundStyle(ZerosColor.ink)
                    if let detail {
                        Text(verbatim: detail).font(.footnote).foregroundStyle(ZerosColor.quiet)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if case .pullRequest(let pullRequest) = row {
                    Text(LocalizedStringKey(pullRequest.state.word)).boardFont(14).foregroundStyle(ZerosColor.quiet)
                        .fixedSize()
                }
            }
            .lineLimit(1)
            .padding(.horizontal, 14)
            .frame(minHeight: detail == nil ? 44 : 50)
            .background(ZerosColor.ink.opacity(isSelected ? 0.08 : 0))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("composer-list-row")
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
        // The agents' own line for it is about the model's memory, and too long for a phone.
        case .command(let command) where command.kind == .command && command.name == "compact":
            String(localized: "Make room in a long chat")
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

/// All, Commands and Skills, above the rows of "/".
private struct ComposerListTabs: View {
    let chosen: SlashCommands.Tab
    let choose: (SlashCommands.Tab) -> Void

    var body: some View {
        HStack(spacing: 4) {
            ForEach(SlashCommands.Tab.allCases, id: \.self) { tab in
                Button { choose(tab) } label: { label(tab) }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(tab == chosen ? .isSelected : [])
                    .accessibilityIdentifier("composer-list-tab-\(tab.title)")
            }
        }
        .padding(.horizontal, 10).padding(.top, 2).padding(.bottom, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func label(_ tab: SlashCommands.Tab) -> some View {
        Text(LocalizedStringKey(tab.title)).boardFont(14, weight: tab == chosen ? .medium : .regular)
            .foregroundStyle(tab == chosen ? ZerosColor.ink : ZerosColor.secondary)
            .lineLimit(1).minimumScaleFactor(0.5)
            .padding(.horizontal, 12).frame(minHeight: 30)
            .background(ZerosColor.ink.opacity(tab == chosen ? 0.10 : 0), in: .capsule)
            // The touch is wider than what you see, and the row counts what you see.
            .padding(.horizontal, 2).padding(.vertical, 7)
            .contentShape(.rect)
            .padding(.horizontal, -2).padding(.vertical, -7)
    }
}

/// Grey lines where the rows will be, with a light passing over them.
private struct ComposerListResting: View {
    private static let widths: [(name: CGFloat, detail: CGFloat)] = [(154, 192), (119, 149), (174, 217)]

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Self.widths.indices, id: \.self) { index in
                let widths = Self.widths[index]
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 6).frame(width: 20, height: 20)
                    VStack(alignment: .leading, spacing: 8) {
                        RoundedRectangle(cornerRadius: 5).frame(width: widths.name, height: 10)
                        RoundedRectangle(cornerRadius: 4).frame(width: widths.detail, height: 8).opacity(0.7)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14).frame(height: 50)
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
