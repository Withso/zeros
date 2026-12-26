import SwiftUI
import ZerosCore

/// A picture in the chat, which a tap opens over the whole screen.
struct SessionPictureView: View {
    let picture: SessionPicture
    let model: SessionModel
    @State private var image: UIImage?
    @State private var failure: SessionFileFailure?
    @State private var tries = 0
    @Namespace private var space
    @Environment(\.openURL) private var openURL

    var body: some View {
        let shown = image ?? model.files.known(picture)
        Group {
            if picture.isDrawing || (shown == nil && failure == .unknownKind) {
                SessionFileCard(name: picture.name, open: page)
            } else if let shown {
                Button { model.open(pictures: [picture], at: 0, from: space) } label: { drawn(shown) }
                    .buttonStyle(.plain)
                    .matchedTransitionSource(id: picture.id, in: space)
                    .accessibilityLabel(Text(verbatim: picture.name))
                    .accessibilityAddTraits(.isImage)
                    .accessibilityIdentifier("session-picture")
            } else if let failure {
                SessionFileCard(name: picture.name, note: Text(failure.pictureWords), icon: "lucide-image") { retry(failure) }
            } else {
                placeholder
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: SessionPictureAsk(key: picture.key, tries: tries, runs: model.isRunning)) { await load() }
    }

    private func drawn(_ image: UIImage) -> some View {
        SessionPictureBox(picture: model.files.shape(of: picture) ?? image.size) {
            Image(uiImage: image).resizable().interpolation(.high)
        }
        .sessionPictureEdge(SessionPictureFit.radius)
    }

    private var placeholder: some View {
        SessionPictureBox(picture: model.files.shape(of: picture)) { ZerosColor.ink.opacity(0.06) }
            .sessionPictureEdge(SessionPictureFit.radius)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading \(picture.name)")
    }

    private func load() async {
        guard !picture.isDrawing else { return }
        failure = nil
        let files = model.files
        if files.known(picture) == nil, let saved = await files.saved(picture) { image = saved }
        do {
            image = try await files.picture(picture)
        } catch {
            failure = SessionFileFailure(error)
        }
    }

    /// Asking a sleeping workspace again helps nothing: its page says so and has the button that starts it.
    private func retry(_ failure: SessionFileFailure) {
        if failure == .asleep { page() } else { tries += 1 }
    }

    private func page() {
        switch picture.source {
        case .path(let path): model.open(file: path, attachment: picture.id)
        case .web(let url): openURL(url)
        case .data: tries += 1
        }
    }
}

/// When a picture or file is asked for: at first, after a tap, and when the workspace begins to run.
nonisolated struct SessionPictureAsk: Equatable, Sendable {
    let key: String
    let tries: Int
    let runs: Bool
}

nonisolated enum SessionPictureFit {
    static let radius: CGFloat = 18
    /// Taller pictures get narrower instead, so one screenshot doesn't fill the whole screen.
    static let tallest: CGFloat = 440

    /// As wide as the text in its own proportions, and never larger than it is: a small icon stays small. The place of a
    /// picture nothing is known of yet is 4 to 3.
    static func size(of picture: CGSize?, in width: CGFloat) -> CGSize {
        guard let picture, picture.width > 0, picture.height > 0 else { return CGSize(width: width, height: (width * 0.75).rounded()) }
        let part = min(width / picture.width, tallest / picture.height, 1)
        return CGSize(width: max(1, (picture.width * part).rounded()), height: max(1, (picture.height * part).rounded()))
    }
}

/// Gives a picture its place before it is there, and the same one afterwards.
nonisolated struct SessionPictureBox: Layout {
    let picture: CGSize?

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 350
        return SessionPictureFit.size(of: picture, in: width)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for view in subviews { view.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size)) }
    }
}

extension View {
    /// Round corners with a hairline, as every picture in the chat has.
    func sessionPictureEdge(_ radius: CGFloat) -> some View {
        clipShape(.rect(cornerRadius: radius))
            .overlay { RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(ZerosColor.ink.opacity(0.10), lineWidth: 0.5) }
            .contentShape(.rect(cornerRadius: radius))
    }
}

/// A file as a small card: its icon, its name, and one quiet line such as "4 KB" or why it can't be shown.
struct SessionFileCard: View {
    let name: String
    var note: Text?
    var icon = "lucide-file-text"
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 10) {
                Image(icon).font(.body).foregroundStyle(ZerosColor.secondary)
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: name).boardFont(14).foregroundStyle(ZerosColor.ink).truncationMode(.middle)
                    if let note { note.boardFont(12, relativeTo: .caption).foregroundStyle(ZerosColor.secondary) }
                }
                .lineLimit(1)
            }
            .padding(.leading, 10).padding(.trailing, 12).padding(.vertical, 8)
            .frame(minHeight: 52)
            .background(ZerosColor.ink.opacity(0.08), in: .rect(cornerRadius: 14))
            .contentShape(.rect(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("session-file")
    }
}

extension SessionModel {
    /// Files can be read. Only a workspace that runs answers.
    var isRunning: Bool { row?.state == .known(.running) }

    /// Opens a file of the workspace as a sheet, at a line if one is named. `attachment`: the id of one you sent.
    func open(file path: String, line: Int? = nil, attachment: String? = nil) {
        let file = SessionDestination(id: "file-\(path)-\(line ?? 0)") {
            AnyView(SessionFileSheet(path: path, line: line, attachment: attachment, model: self))
        }
        // From a sheet, such as a group's steps, it opens over that sheet.
        if sheet == nil { sheet = file } else { over = file }
    }

    /// Opens pictures over the whole screen, at one of them. `space`: where each one stands under its own id, so it grows
    /// out of its place and goes back into it.
    func open(pictures: [SessionPicture], at index: Int, from space: Namespace.ID? = nil) {
        guard pictures.indices.contains(index) else { return }
        cover = SessionDestination(id: "pictures-\(pictures[index].id)") {
            AnyView(SessionPictureViewer(pictures: pictures, at: index, model: self, space: space))
        }
    }
}
