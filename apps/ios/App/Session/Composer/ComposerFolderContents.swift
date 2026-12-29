import SwiftUI
import ZerosCore

/// The file rows from the mention list, limited to the chosen folder.
struct ComposerFolderContents: View {
    let pill: ComposerPill
    let model: SessionModel
    @State private var files: [PathMention]?
    @State private var failed = false
    @State private var tries = 0

    var body: some View {
        SessionSheet(title: pill.label, detents: [.large]) {
            if model.listsAsleep {
                SessionAsleep(model: model) {}.onAppear { files = nil }
            } else {
                content.task(id: tries) { await read() }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let files {
            if files.isEmpty {
                QuietScreen(line: "No matches")
            } else {
                List(files) { file in
                    ComposerListRow(row: .path(file), isSelected: false) { model.open(file: file.entry.path) }
                        .listRowInsets(EdgeInsets())
                }
                .listStyle(.insetGrouped)
            }
        } else if failed {
            QuietScreen(line: "Couldn’t load files", button: "Try again") { tries += 1 }
        } else {
            SessionSheetLoader()
        }
    }

    private func read() async {
        failed = false
        guard let loader = model.makeLoader() else { failed = true; return }
        do {
            let paths = try await loader.contents(of: pill.value)
            if !Task.isCancelled { files = paths }
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }
}
