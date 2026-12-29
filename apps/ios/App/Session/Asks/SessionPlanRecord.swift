import SwiftUI

/// A folded plan, with the decision when known. A tap opens it again, to read.
struct SessionPlanRecord: View {
    let plan: SessionPlan
    let approved: Bool?
    @State private var opened = false

    var body: some View {
        Button { opened = true } label: { words }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the whole plan")
            .accessibilityIdentifier("plan-record")
            .sheet(isPresented: $opened) { SessionPlanSheet(plan: plan) }
    }

    private var words: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if let approved {
                Image(approved ? "lucide-check" : "lucide-x").font(.callout).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 2) {
                if let approved {
                    (approved ? Text("Plan approved") : Text("Plan rejected")).boardFont(15).foregroundStyle(ZerosColor.secondary)
                }
                Text(verbatim: plan.title).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            RowChevron()
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}
