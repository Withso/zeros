import SwiftUI
import ZerosCore

/// One thing in the chat. It is drawn again only when it changes itself, so that the words an agent writes at the end of
/// a long chat don't touch what stands above.
struct SessionItemView: View, Equatable {
    let row: SessionTimelineRow
    let model: SessionModel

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
        case .words(let words): SessionWordsView(words: words, turn: row.turn, model: model)
        case .work(let work): SessionWorkLine(work: work, model: model)
        case .helpers(let helpers): SessionHelpersCard(helpers: helpers, model: model)
        case .line(let line): SessionThinLine(line: line)
        case .answered(let row): SessionAnsweredQuestions(items: SessionAnsweredQuestion.all(in: row.fields))
        case .plan(let row): plan(row)
        case .note(_, let text): SessionQuietLine(text: text)
        case .unknown:
            SessionQuietLine(text: String(localized: "Update Zeros to see this message")).accessibilityIdentifier("unknown-message")
        }
    }

    private func plan(_ row: SessionRow) -> some View {
        SessionPlanRecord(plan: SessionPlan(markdown: row.fields["rawInput"]?.objectValue?["plan"]?.text ?? ""),
                          approved: row.fields["status"]?.text == "completed")
    }
}
