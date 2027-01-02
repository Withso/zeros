import SwiftUI
import ZerosCore

/// Leaving a question without an answer: the agent goes on with its own judgment, or hears a no.
nonisolated enum SessionQuestionLeave: Equatable { case skip, decline }

/// A question the agent waits on, above the message field: one question, several to go through, a secret, or a tool's
/// form. `LiveAskDraft` decides what an answer is; the card only draws it.
struct SessionQuestionCard: View {
    let question: LiveQuestion
    let state: LiveAskSession.AnswerState?
    /// "1 of 2", when several cards wait.
    let place: Text?
    @Binding var draft: LiveAskDraft
    /// The most the whole card takes. What is more scrolls, and the buttons stay in sight.
    var maxHeight: CGFloat = 380
    let send: ([LiveAnswer]) -> Void
    let leave: (SessionQuestionLeave) -> Void
    /// Sends the last answer once more.
    let again: () -> Void
    /// Secrets by question. They live as long as the card and never reach the draft, which outlives it.
    @State private var secrets: [String: String] = [:]
    /// Whether you changed something since the last answer left this card. Nil while this card has sent none.
    @State private var changed: Bool?
    /// How high the buttons are, with what stands around them: the rest is the question's.
    @State private var foot: CGFloat = 44
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        if let end = question.expiresAt {
            TimelineView(SessionSkipSchedule(end: end)) { context in
                card(left: SessionQuestionTime.left(until: end, at: context.date))
            }
        } else {
            card(left: nil)
        }
    }

    private func card(left: String?) -> some View {
        let filled = SessionQuestionWords.filled(draft, with: secrets, for: question)
        let page = SessionQuestionWords.page(filled, of: question)
        let buttons = buttons(filled, ending: left != nil), problem = SessionAnswerProblem.text(state)
        return SessionCard {
            asked(filled, page: page, corner: corner(left, page: page))
            // A question that is answered in the message field may have nothing under it.
            if direct != nil || buttons.side != nil || buttons.main != nil || problem != nil {
                VStack(spacing: SessionCardMetrics.gap) {
                    if let problem { SessionCardNote(text: problem, bad: true) }
                    actions(buttons, filled: filled, page: page)
                    if several { SessionQuestionDots(count: question.items.count, page: page) }
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { foot = $0 }
            }
        }
        .sessionAnswering(state)
        .sensoryFeedback(.selection, trigger: draft.picked)
        .onChange(of: draft) { old, new in
            // Another page is no other answer.
            if old.picked != new.picked || old.words != new.words { changed = true }
        }
        .onChange(of: secrets) { _, new in if !new.isEmpty { changed = true } }
        // The next question may stand in the same place, and its fields may have the same names.
        .onChange(of: question.id) {
            secrets = [:]
            changed = nil
        }
        .accessibilityIdentifier("ask-question")
    }

    @ViewBuilder private func asked(_ filled: LiveAskDraft, page: Int, corner: Text?) -> some View {
        if question.isForm {
            SessionQuestionForm(question: question, corner: corner, draft: $draft, secrets: $secrets, maxHeight: room)
        } else if let direct {
            SessionQuestionLayout(title: SessionQuestionWords.title(direct), corner: corner, maxHeight: room,
                                  scrollsTitle: true) {
                if direct.options.count > 1 {
                    SessionQuestionMore(options: Array(direct.options.dropFirst())) { choose($0, of: direct) }
                }
            }
        } else if several {
            SessionQuestionPages(count: SessionQuestionWords.reachable(filled, of: question),
                                 page: Binding { page } set: { draft.page = $0 }) { index in
                single(question.items[index], filled: filled, corner: index == page ? corner : counter(index))
            }
        } else {
            single(question.items[page], filled: filled, corner: corner)
        }
    }

    private func single(_ item: LiveQuestion.Item, filled: LiveAskDraft, corner: Text?) -> some View {
        SessionQuestionLayout(title: SessionQuestionWords.title(item), corner: corner, maxHeight: room) {
            SessionQuestionRows(item: item, draft: filled, secret: secret(of: item), pick: { pick($0, of: item) },
                                clear: { draft.write("", for: item) }, submit: { press(filled) })
        }
    }

    private func buttons(_ filled: LiveAskDraft, ending: Bool = false) -> SessionQuestionButtons {
        SessionQuestionButtons(question, draft: filled, ending: ending, unconfirmed: state == .unconfirmed, changed: changed)
    }

    @ViewBuilder private func actions(_ buttons: SessionQuestionButtons, filled: LiveAskDraft, page: Int) -> some View {
        if let direct {
            SessionQuestionDirect(options: direct.options, unconfirmed: state == .unconfirmed,
                                  choose: { choose($0, of: direct) }, deny: { go(.decline) }, again: again)
        } else if buttons.side != nil || buttons.main != nil {
            SessionQuestionActions(buttons: buttons) { side in
                switch side {
                case .back: turn(to: page - 1)
                case .skip: go(.skip)
                case .decline: go(.decline)
                }
            } main: {
                press(filled)
            }
        }
    }

    /// The bright button, or the keyboard's own Send in a secret's field.
    private func press(_ filled: LiveAskDraft) {
        let buttons = buttons(filled)
        guard buttons.ready else { return }
        switch buttons.main {
        case .next: turn(to: SessionQuestionWords.page(filled, of: question) + 1)
        case .send: submit(filled)
        case .again: repeatAnswer(filled)
        case nil: break
        }
    }

    /// What the title and the rows may take: never less than one row, however little room there is.
    private var room: CGFloat { max(54, maxHeight - 2 * SessionCardMetrics.padding - SessionCardMetrics.gap - foot) }

    private var several: Bool { !question.isForm && question.items.count > 1 }

    /// The question whose options answer at once.
    private var direct: LiveQuestion.Item? {
        guard question.items.count == 1, let item = question.items.first, item.direct else { return nil }
        return item
    }

    /// The corner has room for one thing: the time that is left, then which question it is, then which card.
    private func corner(_ left: String?, page: Int) -> Text? {
        if let left { return Text("Skips in \(left)") }
        return several ? counter(page) : place
    }

    private func counter(_ index: Int) -> Text {
        Text(verbatim: SessionQuestionWords.counter(index, of: question.items.count))
    }

    private func secret(of item: LiveQuestion.Item) -> Binding<String> {
        Binding { secrets[item.id] ?? "" } set: { secrets[item.id] = $0 }
    }

    private func pick(_ option: String, of item: LiveQuestion.Item) {
        draft.toggle(option, of: item)
        // A picked option takes the place of the words, and the draft doesn't know a secret's.
        if !item.multiSelect { secrets[item.id] = nil }
    }

    private func turn(to page: Int) {
        withAnimation(reduced ? nil : .snappy) { draft.page = page }
    }

    private func submit(_ filled: LiveAskDraft) {
        guard let answers = filled.answers(to: question) else { return }
        changed = false
        send(answers)
    }

    private func choose(_ option: String, of item: LiveQuestion.Item) {
        changed = false
        send([LiveAnswer(questionId: item.id, selectedOptionIds: [option])])
    }

    private func go(_ how: SessionQuestionLeave) {
        changed = false
        leave(how)
    }

    /// The same once more. A card that was built again since then can't know what it sent, so it sends what it shows.
    private func repeatAnswer(_ filled: LiveAskDraft) {
        if changed != false, filled.answers(to: question) != nil { submit(filled) } else { again() }
    }
}

/// The question while you write in the message field: small, but in sight.
struct SessionQuestionSmall: View {
    let question: LiveQuestion
    let draft: LiveAskDraft
    /// What the message field holds: a question without ready answers says where to write until you do.
    let words: String
    /// Puts the keyboard away and shows the whole card.
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    private let padding = EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14)

    var body: some View {
        if typeSize.isAccessibilitySize {
            SessionCard(padding: padding) { SessionLargeWords(rest: 24) { button { lines } } }
        } else {
            button { SessionCard(padding: padding) { lines } }
        }
    }

    private func button(_ label: () -> some View) -> some View {
        Button(action: open) { label().contentShape(.rect(cornerRadius: SessionCardMetrics.radius)) }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Shows the answers")
            .accessibilityIdentifier("ask-question-small")
    }

    private var lines: some View {
        let page = SessionQuestionWords.page(draft, of: question)
        // The field is empty again while your answer is on its way.
        let written = words.isEmpty ? draft.words[question.items[page].id] ?? "" : words
        return VStack(alignment: .leading, spacing: 3) {
            // Longer words would leave no room for yours.
            SessionCardTitle(Text(verbatim: SessionQuestionWords.title(of: question, on: page))).lineLimit(typeSize.sessionLines(3))
            if let line = SessionQuestionWords.small(question, on: page, written: written) {
                Text(verbatim: line).boardFont(14).foregroundStyle(ZerosColor.secondary)
                    .lineLimit(typeSize.sessionLines(1)).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Wakes the card once a second in a question's last five minutes, and lets it sleep before.
nonisolated struct SessionSkipSchedule: TimelineSchedule {
    let end: Date

    func entries(from start: Date, mode: TimelineScheduleMode) -> [Date] { SessionQuestionTime.ticks(from: start, until: end) }
}

/// A title over what belongs to it, at most `maxHeight` high.
struct SessionQuestionLayout<Rows: View>: View {
    let title: String
    let corner: Text?
    let maxHeight: CGFloat
    var scrollsTitle = false
    @ViewBuilder let rows: Rows
    @Environment(\.dynamicTypeSize) private var typeSize

    /// A long title scrolls with the rows: standing still it would leave them no room.
    private var moves: Bool { scrollsTitle || typeSize.isAccessibilitySize || title.count > 160 }

    var body: some View {
        VStack(alignment: .leading, spacing: SessionCardMetrics.gap) {
            if !moves { head }
            ScrollView {
                VStack(alignment: .leading, spacing: SessionCardMetrics.gap) {
                    if moves { head }
                    rows
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .accessibilityIdentifier("ask-rows")
        }
        .frame(maxHeight: maxHeight).fixedSize(horizontal: false, vertical: true)
    }

    private var head: some View { SessionCardTitle(title: Text(verbatim: title)) { corner } }
}

/// One question's answers: the ready ones, your own words, or the field for a secret.
private struct SessionQuestionRows: View {
    let item: LiveQuestion.Item
    let draft: LiveAskDraft
    @Binding var secret: String
    let pick: (String) -> Void
    let clear: () -> Void
    let submit: () -> Void

    /// Your own words for this question, from the message field or suggested by the provider.
    private var own: String? {
        guard item.allowOther, !item.secret, let words = draft.words[item.id], !words.isEmpty else { return nil }
        return words
    }

    var body: some View {
        if item.options.isEmpty, own == nil, !item.secret {
            SessionCardNote(text: Text("Write your answer below"))
        } else {
            SessionCardRows(spacing: 2) {
                ForEach(item.options) { option in
                    SessionQuestionOption(label: option.label, detail: option.description, several: item.multiSelect,
                                          picked: draft.isPicked(option.id, of: item)) { pick(option.id) }
                }
                if let own {
                    SessionQuestionOption(label: own, detail: nil, several: item.multiSelect, picked: true, pick: clear)
                }
                if item.secret, item.allowOther {
                    SessionSecretField(label: Text(verbatim: SessionQuestionWords.title(item)), placeholder: item.cardPrompt,
                                       text: $secret, submit: submit)
                }
            }
        }
        if item.secret {
            SessionCardNote(text: Text("It goes only to the tool and isn’t kept in the chat."), size: 14)
        }
    }
}

/// A reader can see every prompt and option, including those after the first question in a form.
struct SessionReadOnlyQuestion: View {
    let items: [LiveQuestion.Item]
    let place: Text?
    let maxHeight: CGFloat

    var body: some View {
        SessionCard {
            SessionCardFit(maxHeight: maxHeight) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    SessionCardTitle(title: Text(verbatim: SessionQuestionWords.title(item))) { if index == 0 { place } }
                    if !item.options.isEmpty {
                        SessionCardRows(spacing: 2) {
                            ForEach(Array(item.options.enumerated()), id: \.offset) { _, option in
                                SessionQuestionOption(label: option.label, detail: option.description, several: false, picked: false, pick: nil)
                            }
                        }
                    }
                }
            } buttons: {}
        }
        .accessibilityIdentifier("ask-question")
    }
}

/// One ready answer: Apple's tick at the right where one counts, a round mark at the left where several can.
private struct SessionQuestionOption: View {
    let label: String
    let detail: String?
    let several: Bool
    let picked: Bool
    let pick: (() -> Void)?

    var body: some View {
        if let pick {
            Button(action: pick) { row.contentShape(.rect) }
                .buttonStyle(.plain)
                .accessibilityAddTraits(picked ? .isSelected : [])
                .accessibilityIdentifier("ask-option")
        } else {
            row
        }
    }

    private var row: some View {
        HStack(spacing: 12) {
            if pick != nil, several { mark }
            words
            if pick != nil, !several { tick }
        }
        .padding(.vertical, 2)
        .frame(minHeight: 50)
    }

    private var about: String? { detail?.isEmpty == false ? detail : nil }

    private var words: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(name)
            if let about { Text(verbatim: about).boardFont(14).foregroundStyle(ZerosColor.quietInRows) }
        }
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// One text, so that the mark flows on after the label's last word.
    private var name: AttributedString {
        let (words, recommended) = SessionQuestionWords.label(label)
        var name = AttributedString(words)
        name.font = Font.body
        name.foregroundColor = ZerosColor.ink
        guard recommended else { return name }
        var mark = AttributedString(" " + String(localized: "Recommended"))
        mark.font = Font.footnote
        mark.foregroundColor = ZerosColor.quietInRows
        return name + mark
    }

    /// It keeps its place while it is off, so that a tap doesn't break the lines anew.
    private var tick: some View {
        Image("lucide-check").boardFont(19, relativeTo: .body).foregroundStyle(ZerosColor.ink)
            .opacity(picked ? 1 : 0)
            .accessibilityHidden(true)
    }

    private var mark: some View {
        Image(systemName: picked ? "checkmark.circle.fill" : "circle").font(.title3)
            .symbolRenderingMode(.palette)
            .foregroundStyle(picked ? ZerosColor.canvas : ZerosColor.quiet, ZerosColor.ink)
            .accessibilityHidden(true)
    }
}

/// A key or a password in Apple's own field. The keyboard learns nothing from it and offers no saved password.
struct SessionSecretField: View {
    /// What the field is for, as VoiceOver reads it.
    let label: Text
    let placeholder: Text
    @Binding var text: String
    let submit: () -> Void
    @State private var shown = false
    @FocusState private var focus: Kind?
    @Environment(\.scenePhase) private var scene

    private nonisolated enum Kind { case hidden, shown }

    var body: some View {
        HStack(spacing: 0) {
            field.font(.body).foregroundStyle(ZerosColor.ink)
                .textContentType(UITextContentType(rawValue: ""))
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.send)
                .onSubmit(submit)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                // All of the row is the field, not only its line of words.
                .contentShape(.rect)
                .onTapGesture { focus = shown ? .shown : .hidden }
                .accessibilityIdentifier("ask-secret")
            eye
        }
        // iOS takes a picture of the app when you leave it.
        .onChange(of: scene) { _, scene in if scene != .active { shown = false } }
    }

    @ViewBuilder private var field: some View {
        if shown {
            TextField(text: $text, prompt: placeholder) { label }
                .focused($focus, equals: .shown)
                .privacySensitive()
                // Revealing the text is visual only. Keep secure entry for assistive technologies.
                .accessibilityRepresentation { SecureField(text: $text, prompt: placeholder) { label } }
        } else {
            SecureField(text: $text, prompt: placeholder) { label }.focused($focus, equals: .hidden)
        }
    }

    private var eye: some View {
        Button {
            // They are two fields: the keyboard stays only when the cursor goes along.
            let writing = focus != nil
            shown.toggle()
            if writing { focus = shown ? .shown : .hidden }
        } label: {
            Image(shown ? "lucide-eye" : "lucide-eye-off").font(.body).foregroundStyle(ZerosColor.secondary)
                .frame(width: 46, height: 46).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(shown ? Text("Hide what you wrote") : Text("Show what you wrote"))
        .accessibilityIdentifier("ask-secret-eye")
    }
}

/// Several questions side by side, in Apple's paging: a finger moves between them, and the card is as high as the one in
/// sight.
private struct SessionQuestionPages<Page: View>: View {
    let count: Int
    @Binding var page: Int
    @ViewBuilder let content: (Int) -> Page
    @State private var heights: [Int: CGFloat] = [:]

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 0) {
                ForEach(0..<count, id: \.self) { index in
                    content(index)
                        .padding(.horizontal, SessionCardMetrics.padding)
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[index] = $0 }
                        .containerRelativeFrame(.horizontal)
                        .accessibilityHidden(index != page)
                }
            }
            .scrollTargetLayout()
        }
        .scrollTargetBehavior(.paging)
        .scrollPosition(id: shown)
        .scrollIndicators(.hidden)
        .frame(height: heights[page], alignment: .top)
        // The pages move up to the card's own edge.
        .padding(.horizontal, -SessionCardMetrics.padding)
    }

    private var shown: Binding<Int?> {
        Binding { page } set: { if let next = $0 { page = next } }
    }
}

/// Where you are among the questions. The title's corner says it in words.
private struct SessionQuestionDots: View {
    let count: Int
    let page: Int

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<count, id: \.self) { index in
                Circle().fill(index == page ? ZerosColor.ink : ZerosColor.ink.opacity(0.35)).frame(width: 6, height: 6)
            }
        }
        .frame(maxWidth: .infinity)
    }
}

private struct SessionQuestionActions: View {
    let buttons: SessionQuestionButtons
    let side: (SessionQuestionButtons.Side) -> Void
    let main: () -> Void
    @ScaledMetric(relativeTo: .callout) private var narrow: CGFloat = 104
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        SessionCardActions {
            if let which = buttons.side {
                SessionCardButton(title: title(which), id: id(which)) { side(which) }
                    .frame(maxWidth: buttons.narrow && !typeSize.isAccessibilitySize ? narrow : .infinity)
            }
            if let which = buttons.main {
                SessionCardButton(title: Text(verbatim: buttons.title), bright: true, id: id(which), action: main)
                    .disabled(!buttons.ready)
            }
        }
    }

    private func title(_ side: SessionQuestionButtons.Side) -> Text {
        switch side {
        case .back: Text("Back")
        case .skip: Text("Skip")
        case .decline: Text("Decline")
        }
    }

    private func id(_ side: SessionQuestionButtons.Side) -> String {
        switch side {
        case .back: "ask-back"
        case .skip: "ask-skip"
        case .decline: "ask-decline"
        }
    }

    private func id(_ main: SessionQuestionButtons.Main) -> String {
        switch main {
        case .next: "ask-next"
        case .send: "ask-send"
        case .again: "ask-again"
        }
    }
}

/// An approval that comes as a question: each option answers at once, and "Deny" is always there, as on the Mac.
private struct SessionQuestionDirect: View {
    let options: [LiveQuestion.Option]
    let unconfirmed: Bool
    let choose: (String) -> Void
    let deny: () -> Void
    let again: () -> Void

    var body: some View {
        SessionCardActions {
            SessionCardButton(title: Text("Deny"), id: "ask-deny", action: deny)
            if unconfirmed {
                SessionCardButton(title: Text("Try again"), bright: true, id: "ask-again", action: again)
            } else if let first = options.first {
                SessionCardButton(title: Text(verbatim: first.label), bright: true, id: "ask-allow") { choose(first.id) }
            }
        }
    }
}

/// The options that hold for longer, each on a line of its own since their names are long.
private struct SessionQuestionMore: View {
    let options: [LiveQuestion.Option]
    let choose: (String) -> Void

    var body: some View {
        VStack(spacing: 8) {
            ForEach(options) { option in
                SessionCardButton(title: Text(verbatim: option.label), id: "ask-option") { choose(option.id) }
            }
        }
    }
}
