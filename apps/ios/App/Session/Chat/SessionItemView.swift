import SwiftUI

/// One thing in the chat, as it stands there and on a helper's page.
struct SessionItemView: View {
    let item: SessionItem
    let page: SessionPage
    let model: SessionModel

    var body: some View {
        switch item {
        case .message(let message): Text(verbatim: message.text).font(.body)
        case .words(let words): Text(verbatim: words.text).font(.body)
        case .work(let work): SessionWorkLine(work: work, model: model)
        case .helpers(let helpers): SessionHelpersCard(helpers: helpers, model: model)
        case .line(let line): Text(verbatim: line.text).font(.footnote)
        case .note(_, let text): Text(verbatim: text).font(.footnote)
        case .answered, .plan, .unknown: EmptyView()
        }
    }
}
