import SwiftUI

/// The message field of a session.
struct SessionComposer: View {
    let model: SessionModel

    var body: some View {
        Text("Send follow up").font(.body).foregroundStyle(ZerosColor.secondary)
            .padding(.horizontal, 18)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .glassEffect(.regular, in: .capsule)
    }
}
