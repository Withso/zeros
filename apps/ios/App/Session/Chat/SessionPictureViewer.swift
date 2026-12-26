import SwiftUI
import ZerosCore

/// Pictures to look at, and the one to begin with.
struct SessionPictureShow: Identifiable {
    let pictures: [SessionPicture]
    let index: Int
    /// Where each picture stands in the chat, under its own id.
    let space: Namespace.ID?

    var id: String { pictures[index].id }
}

/// Pictures over the whole screen: swipe to the next one, pinch or tap twice to look closer, pull down to close. Apple's
/// Quick Look can't be it: it wants every picture as a file first, and brings its own bars, title and "Done".
struct SessionPictureViewer: View {
    let pictures: [SessionPicture]
    let model: SessionModel
    let space: Namespace.ID?
    @State private var current: Int?
    @State private var hidesBars = false
    /// The pictures as files, for Apple's share sheet.
    @State private var files: [Int: URL] = [:]
    @Namespace private var own
    @Environment(\.dismiss) private var dismiss

    init(_ show: SessionPictureShow, model: SessionModel) {
        self.model = model
        pictures = show.pictures
        space = show.space
        _current = State(initialValue: show.index)
    }

    private var index: Int { min(max(0, current ?? 0), pictures.count - 1) }

    var body: some View {
        NavigationStack {
            pages
                .background { Color.black.ignoresSafeArea() }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { bar }
                .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
                .toolbarVisibility(hidesBars ? .hidden : .visible, for: .navigationBar)
                .statusBarHidden(hidesBars)
                .persistentSystemOverlays(hidesBars ? .hidden : .automatic)
        }
        .preferredColorScheme(.dark)
        // It grows out of the picture and goes back into it, and pulling it down closes it. Without a place to go back to
        // it does the same from the middle of the screen.
        .navigationTransition(.zoom(sourceID: pictures[index].id, in: space ?? own))
        .accessibilityAction(.escape) { dismiss() }
        .onDisappear { SessionShareFiles.remove(Array(files.values)) }
    }

    private var pages: some View {
        GeometryReader { screen in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(pictures.indices, id: \.self) { index in
                        SessionPicturePage(picture: pictures[index], model: model, isShown: index == self.index,
                                           tap: { withAnimation(.easeInOut(duration: 0.2)) { hidesBars.toggle() } },
                                           share: { files[index] = $0 })
                            .frame(width: screen.size.width, height: screen.size.height)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $current)
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .scrollEdgeEffectHidden(true, for: .all)
        }
        .ignoresSafeArea()
    }

    @ToolbarContentBuilder private var bar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button(role: .close) { dismiss() }.accessibilityIdentifier("viewer-close")
        }
        ToolbarItem(placement: .principal) {
            if pictures.count > 1 {
                Text("\(index + 1) of \(pictures.count)").boardFont(16, weight: .semibold, relativeTo: .headline)
                    .foregroundStyle(.white).monospacedDigit()
                    .accessibilityIdentifier("viewer-count")
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            SessionShareButton(file: files[index], name: pictures[index].name, picture: model.files.known(pictures[index]))
        }
    }
}

/// Apple's share sheet for one file. It rests until the file is there.
struct SessionShareButton: View {
    let file: URL?
    let name: String
    var picture: UIImage?

    var body: some View {
        Group {
            if let file, let picture {
                ShareLink(item: file, preview: SharePreview(name, image: Image(uiImage: picture))) { icon }
            } else if let file {
                ShareLink(item: file, preview: SharePreview(name)) { icon }
            } else {
                Button {} label: { icon }.disabled(true)
            }
        }
        .accessibilityLabel("Share")
        .accessibilityIdentifier("file-share")
    }

    private var icon: some View { Image("lucide-share") }
}

private struct SessionPicturePage: View {
    let picture: SessionPicture
    let model: SessionModel
    /// The page you look at; the one beside it is ready but still.
    let isShown: Bool
    let tap: () -> Void
    let share: (URL?) -> Void
    @State private var image: UIImage?
    @State private var failure: SessionFileFailure?
    @State private var tries = 0
    @State private var since = Date()

    var body: some View {
        ZStack {
            if let shown = image ?? model.files.known(picture, .whole) {
                SessionZoom(image: shown, name: picture.name, isShown: isShown, tap: tap)
            } else if let failure {
                SessionFileTrouble(failure: failure, words: failure.pictureWords, model: model) { tries += 1 }
            } else {
                RunStream(phase: 0, since: since).accessibilityElement(children: .ignore).accessibilityLabel("Loading")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: SessionPictureAsk(key: picture.key, tries: tries, runs: model.isRunning)) { await load() }
    }

    private func load() async {
        let files = model.files
        failure = nil
        do {
            image = try await files.picture(picture, .whole)
            share(await SessionShareFiles.write(try await files.original(picture), named: picture.name))
        } catch {
            // The small copy from before is better than nothing.
            if image == nil { image = await files.saved(picture) }
            failure = SessionFileFailure(error)
            if let shown = image ?? files.known(picture, .whole), let small = await SessionPictureInk.file(shown) {
                share(await SessionShareFiles.write(small, named: picture.name))
            }
        }
    }
}

/// Files for Apple's share sheet, which takes them from a folder. They go when the page that shares them closes.
nonisolated enum SessionShareFiles {
    private static let folder = URL.temporaryDirectory.appending(path: "SessionShare", directoryHint: .isDirectory)

    @concurrent static func write(_ data: Data, named name: String) async -> URL? {
        let place = folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let file = place.appending(path: clean(name), directoryHint: .notDirectory)
        do {
            try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
            try data.write(to: file, options: .atomic)
            return file
        } catch {
            return nil
        }
    }

    static func remove(_ files: [URL]) {
        for file in files { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    }

    /// A name that can't lead out of its folder.
    static func clean(_ name: String) -> String {
        let name = String(name.map { "/:\\\0".contains($0) ? "-" : $0 }.prefix(120))
        return name.isEmpty || name.allSatisfy { $0 == "." } ? "File" : name
    }
}
