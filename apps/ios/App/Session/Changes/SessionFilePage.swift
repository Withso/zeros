import CoreTransferable
import SwiftUI
import UIKit
import ZerosCore

/// The lines of one changed file, pushed from the list.
struct SessionFilePage: View {
    let model: SessionModel
    @State var path: String
    var pull: PullRequestWork? = nil

    var body: some View {
        SessionFileContent(model: model, path: $path, pull: pull)
            .navigationTitle(Text(verbatim: SessionFilePath(path, in: model.row).name))
            .navigationBarTitleDisplayMode(.inline)
    }
}

/// The same opened from the chat, without the list behind it.
struct SessionFileSheet: View {
    let model: SessionModel
    @State var path: String

    var body: some View {
        SessionSheet(title: SessionFilePath(path, in: model.row).name, detents: [.large], endsItself: true) {
            SessionFileContent(model: model, path: $path)
        }
        .sessionQuestions(model, inSheet: true)
    }
}

/// A file as the list of changes names it, from its path there or on the whole computer.
nonisolated struct SessionFilePath: Equatable {
    let path: String
    let name: String
    let folder: String
    /// The path is sure to begin at the workspace's folder.
    let inWorkspace: Bool

    init(_ path: String, in row: CloudWorkspaceDocument?) {
        var parts = path.split(separator: "/").map(String.init)
        let several = (row?.repositories?.count ?? 0) > 1
        // With several repositories their folders stand in front, as in the list of changes.
        let checkout = (several ? row?.repositories?.first?.checkoutPath : row?.checkoutPath) ?? ""
        let root = checkout.split(separator: "/").map(String.init).dropLast(several ? 1 : 0)
        let known = !root.isEmpty && parts.starts(with: root)
        if path.hasPrefix("/"), known { parts.removeFirst(root.count) }
        inWorkspace = !path.hasPrefix("/") || known
        self.path = parts.joined(separator: "/")
        name = parts.last ?? path
        folder = parts.dropLast().joined(separator: "/")
    }

    func file(in changes: WorkspaceChanges) -> ChangedFile? {
        inWorkspace ? changes.files.first { $0.path == path } : changes.file(at: path)
    }
}

private struct SessionFileContent: View {
    let model: SessionModel
    @Binding var path: String
    var pull: PullRequestWork? = nil

    /// What to read, and again once the list of changes is a newer one.
    private struct Read: Equatable {
        let path: String?
        let round: Int
        let comparison: [String: CloudJSONValue]?
        let awake: Bool
    }

    var body: some View {
        let changes = model.work.changes, place = SessionFilePath(path, in: model.row)
        let list = changes.files(for: pull)
        let file = list.flatMap(place.file)
        SessionChangesContent(model: model, failed: "Couldn’t load the file", pull: pull) { _ in
            if let file, let list {
                SessionFileLoaded(model: model, file: file, comparison: pull?.submission?.comparison)
                    .id(file.path)
                    .safeAreaInset(edge: .bottom) { SessionFileSteps(files: list.files, path: file.path) { path = $0 } }
            } else {
                QuietScreen(line: "This file has no changes any more")
            }
        }
        .navigationSubtitle(Text(verbatim: place.folder))
        .toolbar {
            if !model.isArchived, !model.isViewOnly, !model.isAsleep, let file, let change = changes.page(file, comparison: pull?.submission?.comparison)?.value, SessionShareChange.can(change) {
                ToolbarItem(placement: .topBarTrailing) { SessionShareChange(file: file, change: change) }
            }
        }
        .task(id: Read(path: file?.path, round: changes.round, comparison: pull?.submission?.comparison, awake: !model.isAsleep && model.scope.chats.online)) {
            if let file, !model.isViewOnly, !model.isArchived, !model.isAsleep, model.scope.chats.online {
                await changes.load(file, comparison: pull?.submission?.comparison)
            }
        }
    }
}

/// Shares the lines as text, or the picture.
private struct SessionShareChange: View {
    let file: ChangedFile
    let change: FileChange

    static func can(_ change: FileChange) -> Bool {
        switch change {
        case .lines: true
        case .image(let data): UIImage(data: data) != nil
        default: false
        }
    }

    var body: some View {
        if case .image(let data) = change, let picture = UIImage(data: data).map(Image.init(uiImage:)) {
            ShareLink(item: picture, preview: SharePreview(file.name, image: picture))
        } else {
            ShareLink(item: SessionSharedChange(file: file, change: change), preview: SharePreview(file.name))
        }
    }
}

/// A file's change as `git diff` writes it. It is written only once somebody shares it.
nonisolated struct SessionSharedChange: Transferable {
    let file: ChangedFile
    let change: FileChange

    static var transferRepresentation: some TransferRepresentation {
        ProxyRepresentation { (shared: SessionSharedChange) in shared.change.text(of: shared.file) ?? "" }
    }
}

/// One file of the list: its lines, or why there are none.
private struct SessionFileLoaded: View {
    let model: SessionModel
    let file: ChangedFile
    let comparison: [String: CloudJSONValue]?

    var body: some View {
        let changes = model.work.changes, page = changes.page(file, comparison: comparison)
        if let change = page?.value {
            SessionFileChangeView(change: change, name: file.name)
                // As dark as the chat, for the colours of the lines.
                .background(ZerosColor.canvas.ignoresSafeArea())
                .endsUnderTitle(ZerosColor.canvas)
                .overlay(alignment: .top) { SessionHairline() }
        } else if model.isAsleep || changes.asleep && page?.loading != true {
            SessionAsleep(model: model) { await changes.load(file, again: true, comparison: comparison) }
        } else if !model.scope.chats.online {
            QuietScreen(line: "You’re offline")
        } else if page?.failed == true {
            QuietScreen(line: "Couldn’t load the file", button: "Try again") { Task { await changes.load(file, again: true, comparison: comparison) } }
        } else {
            SessionSheetLoader()
        }
    }
}

private struct SessionFileChangeView: View {
    let change: FileChange
    let name: String

    var body: some View {
        switch change {
        case .lines(let passages): SessionDiffView(passages: passages)
        case .image(let data): SessionFilePicture(data: data, name: name)
        case .binary: QuietScreen(line: "Can’t show this file")
        case .tooLarge: QuietScreen(line: "This file is too large to show")
        case .noLines: QuietScreen(line: "Only the name or its rights changed")
        case .missing: QuietScreen(line: "This file isn’t there any more")
        }
    }
}

private struct SessionFilePicture: View {
    let data: Data
    let name: String
    @State private var picture: UIImage?
    @State private var unreadable = false

    var body: some View {
        ZStack {
            if let picture {
                Image(uiImage: picture).resizable().scaledToFit()
                    // A small one keeps its own size.
                    .frame(maxWidth: picture.size.width, maxHeight: picture.size.height)
                    .clipShape(.rect(cornerRadius: 8))
                    .padding(20)
                    .accessibilityLabel(Text(verbatim: name))
                    .accessibilityIdentifier("file-picture")
            } else if unreadable {
                QuietScreen(line: "Can’t show this file")
            } else {
                SessionSheetLoader()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            picture = await UIImage(data: data)?.byPreparingForDisplay()
            unreadable = picture == nil
        }
    }
}

/// The way to the files before and after this one, in the order of the list.
private struct SessionFileSteps: View {
    let files: [ChangedFile]
    let path: String
    let show: (String) -> Void

    var body: some View {
        if let place = files.firstIndex(where: { $0.path == path }), files.count > 1 {
            HStack(spacing: 2) {
                step("lucide-chevron-up", "Previous file", to: place - 1)
                Text("\(place + 1) of \(files.count)").font(.subheadline).foregroundStyle(ZerosColor.secondary).monospacedDigit()
                    .fixedSize()
                    .accessibilityLabel("File \(place + 1) of \(files.count)")
                    .accessibilityIdentifier("file-place")
                step("lucide-chevron-down", "Next file", to: place + 1)
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 44)
            .background { SessionCardGlass(radius: 22) }
            .padding(.bottom, 8)
        }
    }

    private func step(_ image: String, _ label: LocalizedStringKey, to place: Int) -> some View {
        let exists = files.indices.contains(place)
        return Button { show(files[place].path) } label: {
            Image(image).boardFont(19, relativeTo: .body).foregroundStyle(exists ? ZerosColor.ink : ZerosColor.quiet)
                .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!exists)
        .accessibilityLabel(label)
    }
}
