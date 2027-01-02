import SwiftUI
import ZerosCore

struct SessionQueueBody: View {
    let face: SendQueueFace
    let messages: [SessionQueuedMessage]
    /// The words for a refusal.
    let why: String?
    /// What the button asked for is under way.
    let busy: Bool
    let isFull: Bool
    let small: Bool
    /// Something that needs you stands above it: only one line.
    var oneLine = false
    var openingID: String?
    /// What "Choose an agent" opens; `act` hears of it once you chose.
    var agents: SessionModelChoice?
    /// When opened from an error, folding returns to that error.
    var onFold: (() -> Void)?
    let act: (SendQueueFace.Action) -> Void
    let row: (SessionQueueRowAction) -> Void
    @State private var expanded = false
    private var opened: Bool { expanded || onFold != nil }
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduced

    private var form: SessionQueueHead.Form {
        if opened { return .opened }
        return oneLine ? .line : small ? .small : .closed
    }

    private var words: SessionQueueWords { SessionQueueWords(face, why: why, isFull: isFull, openingID: openingID) }
    private var single: SessionQueuedMessage? { messages.count == 1 && form == .closed ? messages.first : nil }

    var body: some View {
        let preview = !opened && (!oneLine || (openingID != nil && openingID == face.first))
        // A single message waiting for wake keeps its reason below it, even when opened.
        let singleWait = !oneLine && face.wait == .workspace && messages.count == 1 && onFold == nil
        Group {
            if words.isReason && (preview || singleWait) {
                SessionWaitingCard(messages: messages.map(\.words), reason: words.line, isError: words.isBad,
                                   moving: words.loads, id: "queue-card", expanded: opened, open: toggle) {
                    recovery
                } menu: {
                    if messages.count == 1, let message = messages.first { SessionQueueMenu(message: message, act: row) }
                } rows: {
                    SessionQueueList(messages: messages, act: row)
                }
                .transition(.sessionCard)
            } else {
                queue
                    .transition(.sessionCard)
            }
        }
        .onChange(of: small) { _, now in if now { fold() } }
        .onChange(of: oneLine) { _, now in if now { fold() } }
    }

    private var queue: some View {
        SessionCard(radius: form.radius, spacing: 0, padding: EdgeInsets()) {
            VStack(alignment: .leading, spacing: 0) {
                head
                if opened {
                    SessionQueueList(messages: messages, act: row).padding(.bottom, 6).transition(.sessionCard)
                }
            }
            .clipShape(.rect(cornerRadius: form.radius))
            .geometryGroup()
        }
        .accessibilityLabel("Queued messages")
    }

    private var head: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            Button(action: toggle) {
                SessionQueueHead(words: words, form: form, detail: detail, chevron: !opened || onFold != nil || face.action == nil)
            }
            .buttonStyle(.plain)
            .contextMenu { if let single { SessionQueueMenu(message: single, act: row) } }
            .accessibilityLabel(Text(verbatim: words.title + ", " + words.line), isEnabled: opened && words.isReason)
            .accessibilityValue(form == .opened ? Text("Expanded") : Text("Collapsed"))
            .accessibilityIdentifier("queue-card")
            if form != .line {
                recovery
                    .padding(.leading, typeSize.isAccessibilitySize ? 16 : 0).padding(.trailing, 10)
                    .padding(.bottom, typeSize.isAccessibilitySize ? 12 : 0)
            }
        }
        // Only the head: a drag in the list scrolls it.
        .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
            let way = drag.translation
            guard form == .opened, way.height > 40, abs(way.width) < way.height else { return }
            fold()
        })
    }

    @ViewBuilder private var recovery: some View {
        if let action = face.action, let title = words.button {
            if case .chooseAgent = action, let agents, !busy {
                SessionModelPick(title: Text(verbatim: title), choice: agents, id: Self.id(action))
            } else {
                SessionQueueButton(title: title, busy: busy, id: Self.id(action)) { act(action) }
            }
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

    private func toggle() {
        if opened { fold(); return }
        withAnimation(reduced ? nil : .snappy) { expanded = true }
        // The list needs the keyboard's room.
        if small {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
    }

    private func fold() {
        withAnimation(reduced ? nil : .snappy) {
            expanded = false
            onFold?()
        }
    }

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
struct SessionQueueHead: View {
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
    var since: Date? = nil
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
        .padding(.leading, 16).padding(.trailing, words.button == nil || form == .line || typeSize.isAccessibilitySize ? 16 : 0)
        .contentShape(.rect)
    }

    private var bottom: CGFloat {
        switch form {
        case .line: 10
        case .small: 12
        case .closed: 12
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
            if let since, words.loads { RunStream(phase: 0, since: since, side: 12) }
            else if words.loads { SessionQueueLoader(side: 12) }
            // Why a workspace didn't start can take more than the screen at the largest text sizes.
            if words.isBad, typeSize.isAccessibilitySize { SessionLargeWords { line } } else { line }
            if let since {
                Text(since, style: .timer).boardFont(14).monospacedDigit().fixedSize().foregroundStyle(ZerosColor.secondary)
            }
        }
    }

    private var line: some View {
        Text(verbatim: words.line).boardFont(14).lineLimit(nil)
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
    @Environment(\.sessionLoaderMoves) private var moves
    @ScaledMetric private var side: CGFloat
    @State private var since = Date()

    init(side: CGFloat) { _side = ScaledMetric(wrappedValue: side, relativeTo: .subheadline) }

    var body: some View { RunStream(phase: 0, since: moves ? since : nil, side: side) }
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
