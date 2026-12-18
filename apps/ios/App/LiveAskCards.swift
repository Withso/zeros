import SwiftUI
import ZerosCore

/// The Chat board's "cards that need you": one card, an orange edge while it waits, a heading with "Needs you",
/// and its actions bottom right.
struct NeedsYouCard<Content: View>: View {
    let icon: String
    let title: LocalizedStringKey
    let waiting: Bool
    var badge: LocalizedStringKey = "Needs you"
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(icon).foregroundStyle(Color("orange-text")).accessibilityHidden(true)
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if waiting {
                    Text(badge).font(.caption.weight(.semibold)).foregroundStyle(Color("orange-text"))
                }
            }
            content
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14).strokeBorder(waiting ? Color("orange-text").opacity(0.5) : Color("border2"))
        }
        .accessibilityElement(children: .contain)
    }
}

/// A card's actions across its full width, side by side and equally wide as on the Chat board, stacked when they
/// don't fit on one line.
struct CardActions<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if typeSize.isAccessibilitySize {
            VStack(spacing: 8) { content }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { content }
                VStack(spacing: 8) { content }
            }
        }
    }
}

/// A card action's title. At the largest text sizes it wraps onto more lines instead of being cut off.
struct ActionTitle: View {
    let text: Text

    init(_ key: LocalizedStringKey) { text = Text(key) }
    init(verbatim name: String) { text = Text(verbatim: name) }

    var body: some View {
        text.lineLimit(3).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: 28)
    }
}

/// What you chose and wrote on a question card before sending it.
struct QuestionDraft: Equatable {
    var picked: [String: Set<String>]
    var writing: Set<String> = []
    var written: [String: String] = [:]
}

/// How an answer on its way is going, under the card's actions.
struct AnswerStatus: View {
    let state: LiveAskSession.AnswerState?

    var body: some View {
        switch state {
        case .sending:
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text("Sending…")
            }
            .font(.footnote).foregroundStyle(ZerosColor.secondary)
        case .unconfirmed:
            Text("No reply from the workspace. Try again.").font(.footnote).foregroundStyle(ZerosColor.secondary)
        case .expired:
            Text("This ended before your answer arrived.").font(.footnote).foregroundStyle(ZerosColor.secondary)
        case .refused(let message):
            Text(verbatim: String(message.prefix(300))).font(.footnote).foregroundStyle(Color("red-text"))
        case nil:
            EmptyView()
        }
    }
}

/// A question the agent waits on: each question's options with the provider's pick preselected, a free answer when
/// it allows one, then Send answer. A question the agent doesn't wait on is shown, and answered on the Mac.
struct QuestionCard: View {
    let question: LiveQuestion
    let state: LiveAskSession.AnswerState?
    let answer: (BridgeClientFrame) -> Void
    /// Keeps what you chose and wrote outside the card, so a reconnect that sends the question again restores it.
    let keep: (QuestionDraft) -> Void
    @State private var draft: QuestionDraft

    init(question: LiveQuestion, state: LiveAskSession.AnswerState?, saved: QuestionDraft?,
         answer: @escaping (BridgeClientFrame) -> Void, keep: @escaping (QuestionDraft) -> Void) {
        self.question = question
        self.state = state
        self.answer = answer
        self.keep = keep
        // The provider's own pick comes preselected, one at most where only one can be chosen.
        _draft = State(initialValue: saved ?? QuestionDraft(picked: Dictionary(question.items.map { item in
            let offered = item.defaults.filter { id in item.options.contains { $0.id == id } }
            return (item.id, Set(offered.prefix(item.multiSelect ? offered.count : 1)))
        }, uniquingKeysWith: { first, _ in first })))
    }

    private var sending: Bool { state == .sending || !question.blocking }

    private var answers: [LiveAnswer]? {
        var result: [LiveAnswer] = []
        for item in question.items {
            let text = draft.writing.contains(item.id)
                ? draft.written[item.id]?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
            let options = (draft.picked[item.id] ?? []).sorted()
            guard !options.isEmpty || !(text ?? "").isEmpty else { return nil }
            let free = text.flatMap { $0.isEmpty ? nil : $0 }
            result.append(LiveAnswer(questionId: item.id, selectedOptionIds: options, freeText: free))
        }
        return result
    }

    var body: some View {
        NeedsYouCard(icon: "lucide-circle-question-mark", title: "Question", waiting: true) {
            ForEach(question.items) { item in
                VStack(alignment: .leading, spacing: 4) {
                    if let header = item.header, !header.isEmpty {
                        Text(verbatim: header).font(.caption.weight(.semibold)).foregroundStyle(ZerosColor.secondary)
                    }
                    Text(verbatim: item.prompt).font(.body).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    // One row per choice with a hairline between, as on the Chat board.
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(item.options) { option in
                            Divider().overlay(Color("border2"))
                            choice(item, selected: draft.picked[item.id]?.contains(option.id) == true, label: option.label,
                                   detail: option.description, recommended: item.defaults.contains(option.id)) {
                                toggle(item, option.id)
                            }
                        }
                        if item.allowOther {
                            Divider().overlay(Color("border2"))
                            choice(item, selected: draft.writing.contains(item.id), label: String(localized: "Something else…"),
                                   detail: nil, other: true) { toggleWriting(item) }
                            if draft.writing.contains(item.id) { field(item).padding(.bottom, 8) }
                        }
                    }
                    .padding(.top, 8)
                }
            }
            if question.blocking {
                CardActions {
                    Button { if let answers { answer(.answer(question, answers)) } } label: { ActionTitle("Send answer") }
                        .buttonStyle(.glassProminent).tint(.white).foregroundStyle(.black)
                        .disabled(answers == nil)
                }
                .disabled(sending)
                AnswerStatus(state: state)
            } else {
                Text("Answer this question in Zeros on your Mac.").font(.footnote).foregroundStyle(ZerosColor.secondary)
            }
        }
        .sensoryFeedback(.selection, trigger: draft.picked)
        .onChange(of: draft) { _, new in keep(new) }
        .accessibilityIdentifier("question-card")
    }

    private func choice(_ item: LiveQuestion.Item, selected: Bool, label: String, detail: String?,
                        recommended: Bool = false, other: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                mark(item, selected: selected, other: other)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(verbatim: label).foregroundStyle(other && !selected ? ZerosColor.secondary : ZerosColor.ink)
                        if recommended {
                            // A tag, as on the board; the provider's pick also comes preselected.
                            Text("Recommended").font(.caption.weight(.medium)).foregroundStyle(Color("accent-text"))
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(Color("accent-bg"), in: .capsule)
                        }
                    }
                    if let detail, !detail.isEmpty {
                        Text(verbatim: detail).font(.footnote).foregroundStyle(ZerosColor.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(sending)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// The choice's mark: a filled accent tick once chosen, an empty ring or box before, a pencil for your own words.
    @ViewBuilder private func mark(_ item: LiveQuestion.Item, selected: Bool, other: Bool) -> some View {
        Group {
            if other {
                Image("lucide-pencil").foregroundStyle(selected ? ZerosColor.ink : ZerosColor.secondary)
            } else if selected {
                Image(systemName: item.multiSelect ? "checkmark.square.fill" : "checkmark.circle.fill")
                    .symbolRenderingMode(.palette).foregroundStyle(.white, Color("accent"))
            } else {
                Image(item.multiSelect ? "lucide-square" : "lucide-circle").foregroundStyle(ZerosColor.secondary)
            }
        }
        .font(.title3)
        .accessibilityHidden(true)
    }

    @ViewBuilder private func field(_ item: LiveQuestion.Item) -> some View {
        let text = Binding(get: { draft.written[item.id] ?? "" }, set: { draft.written[item.id] = $0 })
        Group {
            if item.secret {
                SecureField("Your answer", text: text)
            } else {
                TextField("Your answer", text: text, axis: .vertical).lineLimit(1...4)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(ZerosColor.canvas, in: .rect(cornerRadius: 10))
        .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color("border2")) }
        .disabled(sending)
        .accessibilityIdentifier("question-other")
    }

    private func toggle(_ item: LiveQuestion.Item, _ id: String) {
        var set = draft.picked[item.id] ?? []
        if item.multiSelect {
            if !set.insert(id).inserted { set.remove(id) }
        } else {
            set = [id]
            draft.writing.remove(item.id)
        }
        draft.picked[item.id] = set
    }

    private func toggleWriting(_ item: LiveQuestion.Item) {
        if draft.writing.contains(item.id) {
            draft.writing.remove(item.id)
        } else {
            draft.writing.insert(item.id)
            if !item.multiSelect { draft.picked[item.id] = [] }
        }
    }
}

/// An approval the agent waits on, as the Chat board draws it: "Run this command?", the whole command and what it
/// will do, Deny and Allow once side by side, and quieter lasting choices under the provider's own names that ask first.
struct ApprovalCard: View {
    let approval: LiveApproval
    let state: LiveAskSession.AnswerState?
    let answer: (BridgeClientFrame) -> Void
    @State private var confirming: LiveApproval.Option?

    private var heading: LocalizedStringKey {
        approval.isCommand ? "Run this command?" : "Allow \(approval.title)?"
    }

    var body: some View {
        NeedsYouCard(icon: "lucide-shield", title: heading, waiting: true) {
            if let detail = approval.detail {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if approval.isCommand {
                        Text(verbatim: "$").foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                    }
                    // All of it, since Allow approves all of it: a long command scrolls inside its box.
                    if detail.count > 600 || detail.count(where: \.isNewline) > 10 {
                        ScrollView { detailText(detail) }.frame(height: 280)
                    } else {
                        detailText(detail)
                    }
                }
                .font(ZerosType.toolTarget)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(ZerosColor.canvas, in: .rect(cornerRadius: 10))
                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color("border2")) }
            } else if !approval.isCommand {
                Text(verbatim: approval.title).font(.subheadline).foregroundStyle(ZerosColor.ink)
            }
            if let summary = approval.summary {
                Text(verbatim: summary).font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            CardActions {
                if let deny = approval.deny {
                    Button { answer(.approve(approval, optionId: deny.id)) } label: { ActionTitle("Deny") }
                        .buttonStyle(.glass).foregroundStyle(ZerosColor.ink)
                }
                if let once = approval.allowOnce {
                    Button { answer(.approve(approval, optionId: once.id)) } label: { ActionTitle("Allow once") }
                        .buttonStyle(.glassProminent).tint(.white).foregroundStyle(.black)
                }
                // A provider with its own options and none of the usual kinds: offer them as it names them.
                ForEach(approval.unknown) { option in
                    Button { answer(.approve(approval, optionId: option.id)) } label: { ActionTitle(verbatim: option.name) }
                        .buttonStyle(.glass).foregroundStyle(ZerosColor.ink)
                }
            }
            // Each lasting choice means only what the provider calls it (this chat, this workspace, a command rule,
            // a host), so it keeps that name here and in the question before it is sent.
            VStack(spacing: 0) {
                ForEach(approval.lasting) { option in
                    // The label carries the 44 pt height, so the whole row height is what you can tap.
                    Button { confirming = option } label: {
                        Text(verbatim: option.name).multilineTextAlignment(.center)
                            .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    }
                    .buttonStyle(.borderless).font(.subheadline).foregroundStyle(Color("accent-text"))
                    .frame(maxWidth: .infinity)
                }
            }
            .confirmationDialog(confirming?.name ?? "", isPresented: Binding(get: { confirming != nil },
                                                                              set: { if !$0 { confirming = nil } }),
                                titleVisibility: .visible, presenting: confirming) { option in
                // Only the provider's own name: the same kind means different things per provider (Codex's "Cancel"
                // ends the turn, its "Approve for session" lasts the session), so the card adds no words of its own.
                Button(option.name, role: option.kind == .rejectAlways ? .destructive : nil) {
                    answer(.approve(approval, optionId: option.id))
                }
                // Named apart from the system's "Cancel", which a provider option may also be called.
                Button("Keep waiting", role: .cancel) {}
            }
            AnswerStatus(state: state)
        }
        .disabled(state == .sending)
        .accessibilityIdentifier("approval-card")
    }

    private func detailText(_ detail: String) -> some View {
        Text(verbatim: detail).foregroundStyle(ZerosColor.ink)
            .textSelection(.enabled).lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("approval-detail")
    }
}

/// One live ask as its card.
struct LiveAskCard: View {
    let ask: LiveAsk
    let connection: LiveAskConnection

    var body: some View {
        switch ask {
        case .question(let question):
            QuestionCard(question: question, state: connection.state(of: ask), saved: connection.draft(for: ask.id),
                         answer: connection.answer, keep: { connection.keep($0, for: ask.id) })
        case .approval(let approval):
            ApprovalCard(approval: approval, state: connection.state(of: ask), answer: connection.answer)
        }
    }
}
