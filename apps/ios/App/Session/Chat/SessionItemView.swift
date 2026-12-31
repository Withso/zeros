import SwiftUI
import ZerosCore

/// One thing in the chat. It is drawn again only when it changes itself, so that the words an agent writes at the end of
/// a long chat don't touch what stands above.
struct SessionItemView: View, Equatable {
    let row: SessionTimelineRow
    let model: SessionModel
    /// On a helper's own page there is nothing to go on from: the chat doesn't know its words.
    var isInChat = true

    nonisolated static func == (left: Self, right: Self) -> Bool { left.row == right.row }

    var body: some View {
        if let stopped = row.stopped {
            VStack(alignment: .leading, spacing: SessionChatMetrics.gap) {
                item
                SessionQuietLine(text: stopped).accessibilityIdentifier("stop-line")
            }
        } else {
            item
        }
    }

    @ViewBuilder private var item: some View {
        switch row.item {
        case .message(let message): SessionMessageView(message: message, isOnItsWay: row.isOnItsWay, model: model)
        case .words(let words): SessionWordsView(words: words, turn: row.turn, showsFooter: row.showsFooter, model: model, isInChat: isInChat)
        case .work(let work): SessionWorkLine(work: work, changes: row.changes, model: model)
        case .helpers(let helpers): SessionHelpersCard(helpers: helpers, model: model)
        case .line(let line) where line.working && isInChat:
            SessionThinLine(line: line).modifier(SessionRunningVisibility(model: model))
        case .line(let line): SessionThinLine(line: line)
        case .answered(_, let questions): SessionAnsweredQuestions(items: questions)
        case .plan(let row): plan(row)
        case .note(_, let text): SessionQuietLine(text: text)
        case .unknown:
            SessionQuietLine(text: String(localized: "Update Zeros to see this message")).accessibilityIdentifier("unknown-message")
        }
    }

    @ViewBuilder private func plan(_ row: SessionRow) -> some View {
        if row.isAgentText {
            SessionPlanRecord(plan: SessionPlan(markdown: row.words), approved: model.store.planDecisions.approved(row.id))
        } else {
            SessionPlanRecord(plan: SessionPlan(markdown: row.fields["rawInput"]?.objectValue?["plan"]?.text ?? ""),
                              approved: row.planApproval)
        }
    }
}

extension SessionItemView {
    /// The same on a helper's page.
    init(item: SessionItem, page: SessionPage, model: SessionModel) {
        self.init(row: SessionTimelineRow(item: item), model: model, isInChat: false)
    }
}
