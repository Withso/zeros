import SwiftUI
import ZerosCore

/// The answer you give an approval: one of the provider's options, or "Allow for this chat", which this phone remembers.
enum SessionApprovalChoice {
    case option(LiveApproval.Option), chat
}

/// The agent waits for your yes to a command, a change or a tool. The card says exactly what would run, then takes one of
/// two answers; ways that hold for longer stand in the round button's menu.
struct SessionApprovalCard: View {
    let approval: LiveApproval
    let state: LiveAskSession.AnswerState?
    /// "1 of 2", when several wait.
    let place: Text?
    /// The name of the repository's or project's folder.
    let workspace: String?
    /// The call's row in the history, where Codex puts the lines of an edit.
    let row: [String: CloudJSONValue]?
    var maxHeight: CGFloat = 380
    let choose: ((SessionApprovalChoice) -> Void)?
    let again: (() -> Void)?

    var body: some View {
        let face = SessionApprovalFace(approval, workspace: workspace, row: row)
        if choose == nil || face.answerable {
            SessionCard {
                SessionCardFit(maxHeight: maxHeight) {
                    SessionCardTitle(title: Text(verbatim: face.title)) { place }
                    SessionApprovalSubject(subject: face.subject, reading: choose == nil)
                    SessionApprovalNotes(face: face, state: state)
                } buttons: {
                    if let choose, let again {
                        SessionApprovalButtons(face: face, unconfirmed: state == .unconfirmed, choose: choose, again: again)
                    }
                }
            }
            .sessionAnswering(state)
            .accessibilityIdentifier("ask-approval")
        } else {
            SessionMacOnlyCard(title: face.title, detail: face.line, place: place)
        }
    }
}

extension SessionApprovalCard {
    /// Reuse the live card's words for the stored call. History carries no execution or answer options.
    init(reading row: SessionRow, chat: String, workspace: String?, place: Text?, maxHeight: CGFloat) {
        let call = LiveApproval.Call(id: row.callID, title: row.title, kind: row.toolKind, input: row.input)
        let command = row.input["command"]?.text
        let approval = LiveApproval(id: row.callID, chatId: chat, executionId: "", title: row.title,
                                    detail: command, isCommand: command != nil, summary: row.input.words("description"),
                                    options: [], call: call)
        self.init(approval: approval, state: nil, place: place, workspace: workspace, row: row.fields,
                  maxHeight: maxHeight, choose: nil, again: nil)
    }
}

/// What the approval is about: the command or path in its box, the changed files, or a tool's values.
private struct SessionApprovalSubject: View {
    let subject: SessionApprovalFace.Subject
    let reading: Bool

    var body: some View {
        switch subject {
        case .box(let text): SessionCodeBox(text: text).accessibilityIdentifier("ask-detail")
        case .files(let preview): SessionChangeFiles(preview: preview, showAll: reading)
        case .values(let values): SessionValueRows(values: values, showAll: reading)
        }
    }
}

/// The quiet words under the box. When an answer went wrong, that stands in their place, in red.
private struct SessionApprovalNotes: View {
    let face: SessionApprovalFace
    let state: LiveAskSession.AnswerState?

    var body: some View {
        if let problem = SessionAnswerProblem.text(state) {
            SessionCardNote(text: problem, bad: true)
        } else if !face.facts.isEmpty || face.note != nil {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(face.facts.enumerated()), id: \.offset) { _, fact in SessionCardNote(text: Text(verbatim: fact)) }
                if let note = face.note { SessionCardNote(text: Text(verbatim: note)) }
            }
        }
    }
}

private struct SessionApprovalButtons: View {
    let face: SessionApprovalFace
    let unconfirmed: Bool
    let choose: (SessionApprovalChoice) -> Void
    let again: () -> Void

    var body: some View {
        if face.own.isEmpty {
            SessionCardActions {
                if let deny = face.deny {
                    SessionCardButton(title: deny.name.map { Text(verbatim: $0) } ?? Text("Deny"), id: "ask-deny") {
                        choose(.option(deny.option))
                    }
                }
                if unconfirmed {
                    tryAgain
                } else {
                    if let allow = face.allow {
                        SessionCardButton(title: Text("Allow once"), bright: true, id: "ask-allow") {
                            choose(.option(allow.option))
                        }
                    }
                    if !face.ways.isEmpty || !face.rules.isEmpty { more }
                }
            }
        } else {
            // The provider's own names are long, so each has a row of its own.
            VStack(spacing: 8) {
                ForEach(face.own) { option in
                    SessionCardButton(title: Text(verbatim: option.name), id: "ask-option") { choose(.option(option)) }
                }
                if unconfirmed { tryAgain }
            }
        }
    }

    private var tryAgain: some View {
        SessionCardButton(title: Text("Try again"), bright: true, id: "ask-again", action: again)
    }

    private var more: some View {
        SessionCardMenu {
            ForEach(face.ways) { way in SessionWayButton(way: way, choose: choose) }
            if !face.ways.isEmpty, !face.rules.isEmpty { Divider() }
            ForEach(face.rules) { way in SessionWayButton(way: way, choose: choose) }
        }
    }
}

/// A way to answer for longer, as a line of Apple's menu.
private struct SessionWayButton: View {
    let way: SessionApprovalFace.Way
    let choose: (SessionApprovalChoice) -> Void

    var body: some View {
        switch way.kind {
        case .chat(let name):
            Button { choose(.chat) } label: {
                Label { Text(verbatim: name) } icon: { Image("lucide-message-square") }
            }
        case .project(let name):
            Button { choose(.option(way.option)) } label: {
                if let split = name.range(of: ": ") {
                    Text(verbatim: String(name[..<split.lowerBound]))
                    Text(verbatim: String(name[split.upperBound...]))
                } else {
                    Text(verbatim: name)
                }
                Image("lucide-folder")
            }
        case .command(let words):
            Button { choose(.option(way.option)) } label: {
                Text("Always allow this command")
                Text(verbatim: words)
                Image("lucide-square-terminal")
            }
        case .other:
            Button(role: way.option.kind == .rejectAlways ? .destructive : nil) { choose(.option(way.option)) } label: {
                Text(verbatim: way.option.name)
            }
        }
    }
}

/// What a connected tool is called with, one row per value. Past the first six the rest opens in place.
struct SessionValueRows: View {
    let values: [SessionCallValue]
    var showAll = false
    @State private var all = false

    var body: some View {
        let shown = showAll || all ? values : Array(values.prefix(SessionCallValue.shown))
        SessionCardRows {
            ForEach(shown) { SessionValueRow(value: $0, widest: values.map(\.name.count).max() ?? 0) }
            if shown.count < values.count {
                Button { all = true } label: {
                    Text(String(localized: "\(values.count - shown.count) more")).boardFont(16, relativeTo: .callout)
                        .foregroundStyle(ZerosColor.quietInRows)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.horizontal, 14).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ask-values-more")
            }
        }
    }
}

private struct SessionValueRow: View {
    let value: SessionCallValue
    /// The longest name's letters: every row's value starts at the same place.
    let widest: Int
    @ScaledMetric(relativeTo: .callout) private var scale: CGFloat = 1
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // The frame's 52 points hold six letters. A longer name wraps before it takes the value's room.
        let column = min(max(52, CGFloat(widest) * 8.6), 116) * scale
        let large = typeSize.isAccessibilitySize
        let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        layout {
            Text(verbatim: value.name).foregroundStyle(ZerosColor.ink)
                .frame(width: large ? nil : column, alignment: .leading)
            Text(verbatim: value.text).foregroundStyle(ZerosColor.quietInRows)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .boardFont(16, relativeTo: .callout)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 14).padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }
}

/// The approval while you write: what it is about in one line, and the way back to the whole card. What you write
/// meanwhile is an ordinary message.
struct SessionApprovalSmall: View {
    let approval: LiveApproval
    var workspace: String?
    /// Puts the keyboard away and shows the whole card.
    let answer: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let face = SessionApprovalFace(approval, workspace: workspace)
        SessionSmallCard {
            Text(verbatim: face.title).boardFont(15, weight: .semibold).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let line = face.line {
                Text(verbatim: line).boardFont(13, design: .monospaced, relativeTo: .footnote)
                    .foregroundStyle(ZerosColor.secondary).lineLimit(typeSize.sessionLines(1))
                    .fixedSize(horizontal: false, vertical: true)
            }
        } button: {
            SessionCardButton(title: Text("Answer"), fits: true, small: true, id: "ask-answer", action: answer)
        }
        .accessibilityIdentifier("ask-approval-small")
    }
}

/// An ask that opens a page of a connected tool, such as its sign-in. Only the address's host stands on the card: it says
/// whose page it is, and the rest of an address is easily made to look like another's.
struct SessionOpenPageCard: View {
    let server: String?
    let page: URL
    let state: LiveAskSession.AnswerState?
    let place: Text?
    var maxHeight: CGFloat = 380
    let open: () -> Void
    let leave: () -> Void

    var body: some View {
        SessionCard {
            SessionCardFit(maxHeight: maxHeight) {
                SessionCardTitle(title: Text(verbatim: Self.title(server))) { place }
                SessionCodeBox(text: page.host() ?? page.absoluteString)
                if let problem = SessionAnswerProblem.text(state) {
                    SessionCardNote(text: problem, bad: true)
                } else {
                    SessionCardNote(text: Text("It opens in Safari. Zeros never sees your password."))
                }
            } buttons: {
                SessionCardActions {
                    SessionCardButton(title: Text("Not now"), id: "ask-leave", action: leave)
                    SessionCardButton(title: Text("Open"), bright: true, id: "ask-open", action: open)
                }
            }
        }
        .sessionAnswering(state)
        .accessibilityIdentifier("ask-page")
    }

    static func title(_ server: String?) -> String {
        if let server { String(localized: "\(server) needs you to sign in") } else { String(localized: "A connected tool needs you to sign in") }
    }
}

/// An ask this app has no answer for. It stays until it is answered on the Mac.
struct SessionMacOnlyCard: View {
    let title: String
    let detail: String?
    let place: Text?
    var maxHeight: CGFloat = 380

    var body: some View {
        SessionCard {
            SessionCardFit(maxHeight: maxHeight) {
                SessionCardTitle(title: Text(verbatim: title)) { place }
                if let detail { SessionCodeBox(text: detail) }
                SessionCardNote(text: Text("Answer this in Zeros on your Mac."))
            } buttons: {
                EmptyView()
            }
        }
        .accessibilityIdentifier("ask-mac-only")
    }
}
