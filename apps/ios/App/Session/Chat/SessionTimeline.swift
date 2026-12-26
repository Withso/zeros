import SwiftUI

/// The chat of a session.
struct SessionTimeline: View {
    let model: SessionModel

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                ForEach(model.page?.groups ?? []) { group in
                    ForEach(group.entries) { entry in Text(verbatim: entry.id).font(.body) }
                }
            }
            .padding(.horizontal, SessionMetrics.margin)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
