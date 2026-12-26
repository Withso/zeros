import SwiftUI

/// A picture in the chat, which a tap opens over the whole screen.
struct SessionPictureView: View {
    let picture: SessionPicture
    let model: SessionModel

    var body: some View { EmptyView() }
}

/// Photos and files above your message.
struct SessionAttachments: View {
    let attachments: [SessionAttachment]
    let model: SessionModel

    var body: some View { EmptyView() }
}

extension SessionModel {
    /// Opens a file of the workspace as a sheet, at a line if one is named.
    func open(file path: String, line: Int? = nil) {}

    /// Opens pictures over the whole screen, at one of them.
    func open(pictures: [SessionPicture], at index: Int) {}
}
