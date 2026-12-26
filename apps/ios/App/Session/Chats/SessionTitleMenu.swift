import SwiftUI

/// The session's title, which opens the workspace's chats.
struct SessionTitleMenu: View {
    let model: SessionModel

    static func title(_ model: SessionModel) -> String { model.row?.name ?? "" }

    var body: some View {
        Text(verbatim: Self.title(model)).font(.headline).foregroundStyle(ZerosColor.ink).lineLimit(1)
    }
}
