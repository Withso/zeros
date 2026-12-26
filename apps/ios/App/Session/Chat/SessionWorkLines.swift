import SwiftUI

/// A finished group of steps: one grey line that opens the sheet.
struct SessionWorkLine: View {
    let work: SessionWork
    let model: SessionModel

    var body: some View { EmptyView() }
}

/// What the agent does now.
struct SessionLiveLine: View {
    let live: SessionLive
    let model: SessionModel

    var body: some View { EmptyView() }
}
