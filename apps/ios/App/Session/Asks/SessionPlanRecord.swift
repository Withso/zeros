import SwiftUI

/// A folded plan, with the decision when known. A tap opens it again, to read.
struct SessionPlanRecord: View {
    let plan: SessionPlan
    let approved: Bool?
    @State private var opened = false

    var body: some View {
        Button { opened = true } label: { SessionDisclosureLine(title: title) }
            .modifier(SessionLineButton(height: 28))
            .accessibilityLabel(Text(verbatim: title))
            .accessibilityHint("Opens the whole plan")
            .accessibilityIdentifier("plan-record")
            .sheet(isPresented: $opened) { SessionPlanSheet(plan: plan) }
    }

    private var title: String {
        guard let approved else { return plan.title }
        return approved ? String(localized: "Plan approved") : String(localized: "Plan rejected")
    }
}
