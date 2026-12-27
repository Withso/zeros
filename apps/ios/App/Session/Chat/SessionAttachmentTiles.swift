import SwiftUI
import ZerosCore

/// Photos and files above your message.
struct SessionAttachments: View {
    let attachments: [SessionAttachment]
    let model: SessionModel
    @Namespace private var space
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let photos = SessionPhotos(attachments), isLarge = typeSize.isAccessibilitySize
        VStack(alignment: .trailing, spacing: 5) {
            if photos.moves {
                // The part that is cut at the screen's edge shows that there is more.
                ScrollView(.horizontal) { row(photos) }
                    .scrollIndicators(.hidden)
                    .scrollClipDisabled()
                    .accessibilityIdentifier("session-photos")
            } else if !photos.pictures.isEmpty {
                row(photos)
            }
            ForEach(photos.files) { file in
                SessionFileCard(name: file.name, note: file.bytes.map { Text(verbatim: SessionFilePlaces.size($0)) }) {
                    if let path = file.path { model.open(file: path, attachment: file.id) }
                }
                .disabled(file.path == nil)
                .frame(maxWidth: isLarge ? .infinity : SessionChatMetrics.bubbleWidth, alignment: .trailing)
            }
        }
    }

    private func row(_ photos: SessionPhotos) -> some View {
        HStack(spacing: 6) { ForEach(photos.pictures.indices, id: \.self) { tile($0, photos) } }
    }

    private func tile(_ index: Int, _ photos: SessionPhotos) -> some View {
        let picture = photos.pictures[index]
        return SessionPhotoTile(picture: picture, thumbnail: photos.thumbnails[index], model: model) {
            model.open(pictures: photos.pictures, at: index, from: space)
        }
        .matchedTransitionSource(id: picture.id, in: space)
    }
}

/// What you sent, as photos to look at and files to open.
nonisolated struct SessionPhotos: Equatable, Sendable {
    /// As many as fit beside each other in the width of a message.
    static let beside = 3

    var pictures: [SessionPicture] = []
    /// For each picture, the small one that came with the message.
    var thumbnails: [String?] = []
    var files: [SessionAttachment] = []

    init(_ attachments: [SessionAttachment]) {
        for attachment in attachments {
            let source = attachment.path.map(SessionPicture.Source.path) ?? attachment.thumbnail.map(SessionPicture.Source.data)
            if attachment.isImage, let source, attachment.mimeType != "image/svg+xml" {
                pictures.append(SessionPicture(id: attachment.id, name: attachment.name, source: source))
                thumbnails.append(attachment.thumbnail)
            } else {
                files.append(attachment)
            }
        }
    }

    /// More of them stand in a row that moves sideways.
    var moves: Bool { pictures.count > Self.beside }
}

private struct SessionPhotoTile: View {
    let picture: SessionPicture
    let thumbnail: String?
    let model: SessionModel
    let open: () -> Void
    @State private var image: UIImage?
    @State private var failed = false

    private static let side: CGFloat = 92

    var body: some View {
        let shown = image ?? model.files.known(picture, .tile)
        Button(action: open) {
            ZerosColor.ink.opacity(0.06)
                .overlay {
                    if let shown {
                        Image(uiImage: shown).resizable().interpolation(.high).scaledToFill()
                    } else if failed {
                        Image("lucide-image").font(.title3).foregroundStyle(ZerosColor.secondary)
                    }
                }
                .frame(width: Self.side, height: Self.side)
                .sessionPictureEdge(14)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: picture.name))
        .accessibilityAddTraits(.isImage)
        .accessibilityIdentifier("session-photo")
        .task(id: SessionPictureAsk(key: picture.key, tries: 0, runs: model.isRunning)) { await load() }
    }

    private func load() async {
        let files = model.files
        failed = false
        if let thumbnail, let small = await files.thumbnail(thumbnail, of: picture) {
            image = small
            return
        }
        if files.known(picture, .tile) == nil, let saved = await files.saved(picture) { image = saved }
        do { image = try await files.picture(picture, .tile) } catch { failed = true }
    }
}
