import SwiftUI
import ZerosCore

/// A file of the workspace as it is now, over the chat: its name and folder, its text with line numbers and colours, or
/// its picture.
struct SessionFileSheet: View {
    let path: String
    let line: Int?
    let attachment: String?
    let model: SessionModel
    private let folder: String?
    @State private var content: Content?
    @State private var failure: SessionFileFailure?
    @State private var tries = 0
    @State private var since = Date()
    /// The file, for Apple's share sheet.
    @State private var file: URL?

    private enum Content: Equatable {
        case text(SessionFileText)
        case picture(UIImage)
    }

    private var name: String { SessionFilePlaces.name(of: path) }

    init(path: String, line: Int?, attachment: String?, model: SessionModel) {
        self.path = path
        self.line = line
        self.attachment = attachment
        self.model = model
        folder = SessionFilePlaces(model.row).folder(of: path)
    }

    var body: some View {
        SessionSheet(title: name, detents: [.large]) {
            Group {
                if let folder { page.navigationSubtitle(Text(verbatim: folder)) } else { page }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { SessionShareButton(file: file, name: name, picture: picture) }
            }
        }
        .task(id: SessionPictureAsk(key: path, tries: tries, runs: model.isRunning)) { await load() }
        .onDisappear { if let file { SessionShareFiles.remove([file]) } }
    }

    private var picture: UIImage? { if case .picture(let image)? = content { image } else { nil } }

    private var page: some View { shown.frame(maxWidth: .infinity, maxHeight: .infinity) }

    @ViewBuilder private var shown: some View {
        switch content {
        case .text(let text) where text.rows == 0:
            SessionQuietWords("This file is empty")
        case .text(let text):
            SessionCodeView(text: text, language: SessionFilePlaces.language(of: path), line: line)
                .ignoresSafeArea(edges: .bottom)
        case .picture(let image):
            SessionZoom(image: image, name: name, isShown: true, tap: {}).ignoresSafeArea(edges: .bottom)
        case nil:
            if let failure {
                SessionFileTrouble(failure: failure, words: failure.words, model: model) { tries += 1 }
            } else {
                RunStream(phase: 0, since: since).accessibilityElement(children: .ignore).accessibilityLabel("Loading")
            }
        }
    }

    private func load() async {
        failure = nil
        do {
            switch try await model.files.file(path, attachment: attachment) {
            case .text(let text):
                content = .text(await SessionFileText.read(text))
                await share(Data(text.utf8))
            case .picture(let picture):
                content = .picture(try await model.files.picture(picture, .whole))
                await share(try await model.files.original(picture))
            }
        } catch {
            // What you are reading stays when the workspace falls asleep.
            if content == nil { failure = SessionFileFailure(error) }
        }
    }

    private func share(_ data: Data) async {
        let next = await SessionShareFiles.write(data, named: name)
        if let file { SessionShareFiles.remove([file]) }
        file = next
    }
}

/// One line in the middle of an empty page, with its button under it.
struct SessionQuietWords<Action: View>: View {
    let words: LocalizedStringResource
    @ViewBuilder let action: Action

    var body: some View {
        VStack(spacing: 18) {
            Text(words).font(.body).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.center)
            action
        }
        .padding(.horizontal, 32)
        // A little above the middle, as drawn.
        .padding(.bottom, 140)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension SessionQuietWords where Action == EmptyView {
    init(_ words: LocalizedStringResource) { self.init(words: words) { EmptyView() } }
}

/// Why a file or picture isn't there, and what you can do: start a sleeping workspace, or try again.
struct SessionFileTrouble: View {
    let failure: SessionFileFailure
    let words: LocalizedStringResource
    let model: SessionModel
    let retry: () -> Void
    @State private var since = Date()
    @State private var starting = false
    @State private var refused = false

    var body: some View {
        SessionQuietWords(words: line) {
            if failure == .asleep {
                if isStarting {
                    RunStream(phase: 0, since: since).accessibilityHidden(true)
                } else if model.canWrite {
                    button(refused ? "Try again" : "Start", id: "file-start") { Task { await start() } }
                }
            } else if failure.canRetry {
                button("Try again", id: "file-retry", action: retry)
            }
        }
    }

    /// Someone can have started it elsewhere, too.
    private var isStarting: Bool { starting || model.row?.state == .known(.starting) }

    private var line: LocalizedStringResource {
        guard failure == .asleep else { return words }
        return isStarting ? "Starting the workspace" : refused ? "The workspace didn’t start" : words
    }

    private func button(_ title: LocalizedStringKey, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).boardFont(15, weight: .medium).foregroundStyle(ZerosColor.ink)
                .frame(minWidth: 104, minHeight: 22)
        }
        .buttonStyle(.glass).buttonBorderShape(.capsule)
        .accessibilityIdentifier(id)
    }

    private func start() async {
        refused = false
        starting = true
        do {
            try await model.workspaces.start(model.workspace)
        } catch {
            starting = false
            refused = true
            return
        }
        // The account's news says when it runs. Without them a minute is enough to say that it takes too long.
        try? await Task.sleep(for: .seconds(60))
        starting = false
    }
}
