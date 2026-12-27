import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Apple's file browser, for several files at once. Each comes as a copy in Zeros's temporary folder, already fetched
/// from iCloud Drive or another app: whoever takes it copies it on and deletes it there.
struct ComposerFiles: UIViewControllerRepresentable {
    /// Every kind of file. A list can't say "but no archives", and one that names the allowed kinds would turn grey
    /// whatever iOS has no name for: Rows.fig, main.rs, Makefile. So an archive can be chosen, and its tile says "Not
    /// allowed". Folders can't be chosen.
    static let types: [UTType] = [.data]

    let picked: ([URL]) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let browser = UIDocumentPickerViewController(forOpeningContentTypes: Self.types, asCopy: true)
        browser.allowsMultipleSelection = true
        browser.delegate = context.coordinator
        return browser
    }

    func updateUIViewController(_ browser: UIDocumentPickerViewController, context: Context) {
        context.coordinator.files = self
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator: NSObject, UIDocumentPickerDelegate {
        fileprivate var files: ComposerFiles

        init(_ files: ComposerFiles) { self.files = files }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            files.picked(urls)
            files.dismiss()
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { files.dismiss() }
    }
}
