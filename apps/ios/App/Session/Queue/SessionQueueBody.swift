import SwiftUI
import ZerosCore

/// Your messages that wait, above the field: how many and why, the button when it needs you, and opened the messages
/// themselves. A tap on its head opens and closes it, a drag down on the head closes it.
struct SessionQueueBody: View {
    let face: SendQueueFace
    let messages: [SessionQueuedMessage]
    /// The words for a refusal.
    let why: String?
    /// What the button asked for is under way.
    let busy: Bool
    let isFull: Bool
    /// You are writing: the title and one line.
    let small: Bool
    /// Something that needs you stands above it: only one line.
    var oneLine = false
    /// What "Choose an agent" opens; `act` hears of it once you chose.
    var agents: SessionModelChoice?
    var onFold: (() -> Void)?
    let act: (SendQueueFace.Action) -> Void
    let row: (SessionQueueRowAction) -> Void
    /// Opened or closed by you.
    @State private var chosen: Bool?
    @Environment(\.dynamicTypeSize) private var typeSize

    private var form: SessionQueueHead.Form {
        // Several messages held by a pause stand open by themselves, as the frame draws them: Resume sends the first one.
        let paused = !small && !oneLine && messages.count > 1 && face.action == .resume
        if onFold != nil || (chosen ?? paused) { return .opened }
        return oneLine ? .line : small ? .small : .closed
    }
    private var words: SessionQueueWords { SessionQueueWords(face, why: why, isFull: isFull) }
    /// The card's only message, which stands in the closed card.
    private var single: SessionQueuedMessage? { messages.count == 1 && form == .closed ? messages.first : nil }

    var body: some View {
        SessionCard(radius: form.radius, spacing: 0, padding: EdgeInsets()) {
            // One piece while the card opens and folds: the messages go along with the head, and end where the card does.
            VStack(alignment: .leading, spacing: 0) {
                head
                if form == .opened {
                    SessionQueueList(messages: messages, act: row).padding(.bottom, 6).transition(.sessionCard)
                } else if let single, words.isReason {
                    VStack(alignment: .leading, spacing: 0) {
                        SessionHairline().padding(.leading, 16).padding(.trailing, face.action == nil ? 16 : 10)
                        message(single)
                    }
                    .transition(.sessionCard)
                }
            }
            .clipShape(.rect(cornerRadius: form.radius))
            .geometryGroup()
        }
        .accessibilityLabel("Queued messages")
        .onChange(of: small) { _, now in if now { fold() } }
        .onChange(of: oneLine) { _, now in if now { fold() } }
    }

    private var head: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            Button(action: toggle) {
                SessionQueueHead(words: words, form: form, detail: detail, chevron: chevron)
            }
            .buttonStyle(.plain)
            .contextMenu { if let single { SessionQueueMenu(message: single, act: row) } }
            .accessibilityValue(form == .opened ? Text("Expanded") : Text("Collapsed"))
            .accessibilityIdentifier("queue-card")
            if let action = face.action, let title = words.button, form != .line {
                button(action, title)
                    .padding(.leading, typeSize.isAccessibilitySize ? 16 : 0).padding(.trailing, 10)
                    .padding(.bottom, typeSize.isAccessibilitySize ? 12 : 0)
            }
        }
        // Only the head: a drag in the list scrolls it.
        .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
            let way = drag.translation
            guard form == .opened, way.height > 40, abs(way.width) < way.height else { return }
            if let onFold { onFold() } else { withAnimation(.snappy) { chosen = false } }
        })
    }

    @ViewBuilder private func button(_ action: SendQueueFace.Action, _ title: String) -> some View {
        if case .chooseAgent = action, let agents, !busy {
            SessionModelPick(title: Text(verbatim: title), choice: agents, id: Self.id(action))
        } else {
            SessionQueueButton(title: title, busy: busy, id: Self.id(action)) { act(action) }
        }
    }

    /// What stands under the title.
    private var detail: SessionQueueHead.Detail {
        if form == .line { return .none }
        if words.isReason { return .reason }
        if form == .small, let next { return .next(String(localized: "Next: \(next.words)")) }
        if let single { return .message(single.words) }
        return .reason
    }

    private var next: SessionQueuedMessage? { messages.first { $0.id == face.first } ?? messages.first }

    /// Not where the frames leave it out: when the only message already stands under its reason, and beside the button
    /// of an opened card.
    private var chevron: Bool { form == .opened ? face.action == nil : single == nil || !words.isReason }

    /// The only message under the reason. It opens the card too, and a hold brings its menu.
    private func message(_ message: SessionQueuedMessage) -> some View {
        Button(action: toggle) {
            Text(verbatim: message.words).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.secondary)
                .lineLimit(2).multilineTextAlignment(.leading)
                .padding(.top, 9).padding(.bottom, 12).padding(.horizontal, 16)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .contextMenu { SessionQueueMenu(message: message, act: row) }
        .accessibilityIdentifier("queued-" + message.id)
    }

    private func toggle() {
        if let onFold { return onFold() }
        let opening = form != .opened
        withAnimation(.snappy) { chosen = opening }
        // The list needs the keyboard's room.
        if opening, small {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
    }

    private func fold() { withAnimation(.snappy) { chosen = nil } }

    private static func id(_ action: SendQueueFace.Action) -> String {
        switch action {
        case .resume: "resume-queue"
        case .check: "check-send"
        case .retry: "retry-send"
        case .chooseAgent: "choose-agent"
        }
    }
}

/// The card's title, with what stands under it.
private struct SessionQueueHead: View {
    enum Form {
        /// Only one line, under a card that needs you.
        case line
        /// The title and one line, while you write.
        case small
        case closed, opened

        var radius: CGFloat {
            switch self {
            case .line: 22
            case .small: SessionCardMetrics.smallRadius
            case .closed, .opened: SessionCardMetrics.radius
            }
        }
    }

    enum Detail {
        case none
        /// Why the messages wait.
        case reason
        /// The message that goes next, while you write.
        case next(String)
        /// The card's only message.
        case message(String)
    }

    let words: SessionQueueWords
    let form: Form
    let detail: Detail
    let chevron: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: chevron && form != .small ? 2 : 1) {
            HStack(spacing: 8) {
                title.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                if chevron {
                    Image(form == .opened ? "lucide-chevron-down" : "lucide-chevron-up").font(.footnote)
                        .foregroundStyle(ZerosColor.quiet).accessibilityHidden(true)
                }
            }
            .frame(minHeight: form == .line ? 24 : chevron ? 28 : 21)
            under
        }
        .multilineTextAlignment(.leading)
        .padding(.top, form == .line || form == .small ? 10 : 12).padding(.bottom, bottom)
        .padding(.leading, 16).padding(.trailing, words.button == nil || form == .line ? 16 : 0)
        .contentShape(.rect)
    }

    private var bottom: CGFloat {
        switch form {
        case .line: 10
        case .small: 12
        // Without a chevron the only message follows, under its hairline.
        case .closed: chevron ? 12 : 9
        case .opened: 2
        }
    }

    /// In the one line there is no room for a reason, except for one in red: it needs you, so it takes the title's place.
    @ViewBuilder private var title: some View {
        if form == .line {
            Text(verbatim: words.isBad ? words.line : words.title).boardFont(15)
                .foregroundStyle(words.isBad ? ZerosColor.deletionText : ZerosColor.secondary)
        } else {
            Text(verbatim: words.title).boardFont(16, weight: .semibold, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
        }
    }

    @ViewBuilder private var under: some View {
        switch detail {
        case .none: EmptyView()
        case .reason: reason
        case .next(let text):
            Text(verbatim: text).boardFont(15).foregroundStyle(ZerosColor.secondary).lineLimit(1)
        case .message(let text):
            Text(verbatim: text).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.secondary).lineLimit(2)
        }
    }

    private var reason: some View {
        HStack(spacing: 7) {
            if words.loads { SessionQueueLoader(side: 12) }
            // Why a workspace didn't start can take more than the screen at the largest text sizes.
            if words.isBad, typeSize.isAccessibilitySize { SessionLargeWords { line } } else { line }
        }
    }

    private var line: some View {
        Text(verbatim: words.line).boardFont(14)
            .foregroundStyle(words.isBad ? ZerosColor.deletionText : ZerosColor.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// The small button beside a card's words. The loader takes its place while what it asked for is under way.
struct SessionQueueButton: View {
    let title: String
    let busy: Bool
    let id: String
    let action: () -> Void

    var body: some View {
        SessionCardButton(title: Text(verbatim: title), small: true, id: id, action: action)
            .fixedSize()
            .opacity(busy ? 0 : 1)
            .disabled(busy)
            .overlay {
                if busy {
                    SessionQueueLoader(side: 20)
                        .accessibilityElement()
                        .accessibilityLabel(Text(verbatim: title))
                        .accessibilityValue("In progress")
                }
            }
    }
}

/// The loader for waiting, running since it came up.
struct SessionQueueLoader: View {
    @ScaledMetric private var side: CGFloat
    @State private var since = Date()

    init(side: CGFloat) { _side = ScaledMetric(wrappedValue: side, relativeTo: .subheadline) }

    var body: some View { RunStream(phase: 0, since: since, side: side) }
}

/// One line about something that needs no answer, always as high, with the time it has taken so far.
struct SessionStatusLine: View {
    let text: Text
    let since: Date
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            SessionCard(radius: SessionCardMetrics.smallRadius,
                        padding: EdgeInsets(top: 11, leading: 16, bottom: 11, trailing: 16)) {
                HStack(spacing: 10) {
                    SessionQueueLoader(side: 14)
                    text.boardFont(15).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(since, style: .timer).boardFont(13, design: .monospaced, relativeTo: .footnote)
                        .foregroundStyle(ZerosColor.secondary).fixedSize()
                    RowChevron()
                }
            }
            .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("status-line")
    }
}
