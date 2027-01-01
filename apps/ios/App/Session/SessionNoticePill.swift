import SwiftUI

/// The one line under a session's title. Its fixed words are short enough to stand whole; only `name`, which can be
/// anything, ends in "…" when there is no room.
struct SessionNotice: Identifiable {
    struct Action {
        /// The button's word; without one the whole pill is the button.
        var title: String?
        let run: @MainActor () -> Void
    }

    let id: String
    var words = ""
    var name = ""
    /// What follows the name.
    var after = ""
    var action: Action?

    var spoken: String { words + name + after }

    static func duration(_ usual: Duration) -> Duration {
        #if DEBUG
        // A test can keep short notices on screen without shortening an explicit Undo or retry window.
        if let seconds = ProcessInfo.processInfo.environment["UI_TEST_NOTICE_SECONDS"].flatMap(Int.init) {
            return max(usual, .seconds(seconds))
        }
        #endif
        return usual
    }
}

/// The place under the title. It takes no room while there is nothing to say.
struct SessionNoticeBar: View {
    let model: SessionModel

    var body: some View {
        // Where the chat can't be shown, its own line in the middle says why.
        let notice = SessionTimelineState.current(model).isQuiet ? nil : model.notice
        VStack(spacing: 0) {
            if let notice {
                SessionNoticePill(notice: notice)
                    .padding(.horizontal, 16)
                    .frame(maxWidth: .infinity)
                    .id(notice.id)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .animation(.snappy(duration: 0.25), value: notice?.id)
    }
}

struct SessionNoticePill: View {
    let notice: SessionNotice
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if let action = notice.action, action.title == nil {
            Button { action.run() } label: { pill(.board.interactive()) }
                .buttonStyle(.plain)
                .accessibilityHint("Tries again")
        } else {
            pill(.board)
        }
    }

    private func pill(_ glass: Glass) -> some View {
        HStack(spacing: 12) {
            line
            if let action = notice.action, let title = action.title {
                Button { action.run() } label: {
                    Text(verbatim: title).font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.ink)
                        .padding(.horizontal, 13).frame(minHeight: 30)
                        .background(ZerosColor.ink.opacity(0.12), in: .capsule)
                        // As high as a touch target, past the pill's own edge.
                        .padding(.vertical, 7).contentShape(.rect).padding(.vertical, -7)
                }
                .buttonStyle(.plain)
                .fixedSize()
                .accessibilityIdentifier("session-notice-action")
            }
        }
        .padding(.leading, 16).padding(.trailing, notice.action?.title == nil ? 16 : 5)
        .frame(minHeight: notice.action?.title == nil ? 36 : 40)
        .glassEffect(glass, in: .capsule)
        // Lower than a touch target by itself.
        .padding(.vertical, 4).contentShape(.rect)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session-notice")
    }

    private var line: some View {
        HStack(spacing: 0) {
            if !notice.words.isEmpty { Text(verbatim: notice.words).layoutPriority(1) }
            if !notice.name.isEmpty { Text(verbatim: notice.name).truncationMode(.tail) }
            if !notice.after.isEmpty { Text(verbatim: notice.after).layoutPriority(1) }
        }
        .font(.subheadline).foregroundStyle(ZerosColor.secondary)
        // One line at every size but the largest, where a cut word would say less than a second line.
        .lineLimit(typeSize.isAccessibilitySize && notice.name.isEmpty ? nil : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: notice.spoken))
    }
}
