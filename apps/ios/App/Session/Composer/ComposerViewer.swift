import QuickLook
import SwiftUI
import UniformTypeIdentifiers
import ZerosCore

extension View {
    /// Apple's viewer for what you brought: zoom, the next one, and a pen for a photo. `open` is the id of the item it
    /// opens at, and nil again once it is closed. `url` is an item's file on this iPhone.
    /// `drawn` comes once the viewer is closed, with a photo's id and a file of what you made of it. The file is the
    /// receiver's to move or delete, and may be of another type than the photo: its ending says which.
    func composerViewer(_ open: Binding<String?>, items: [ComposerItem], url: @escaping (ComposerItem) -> URL?,
                        drawn: @escaping (String, URL) -> Void) -> some View {
        background { ComposerViewer(open: open, items: items, url: url, drawn: drawn) }
    }
}

/// An empty controller that presents the viewer: inside SwiftUI's own cover it would lose its bar and its way to close.
private struct ComposerViewer: UIViewControllerRepresentable {
    @Binding var open: String?
    let items: [ComposerItem]
    let url: (ComposerItem) -> URL?
    let drawn: (String, URL) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIViewController {
        let controller = UIViewController()
        controller.view.isUserInteractionEnabled = false
        return controller
    }

    func updateUIViewController(_ controller: UIViewController, context: Context) {
        context.coordinator.viewer = self
        if let open { context.coordinator.show(open, over: controller) }
    }

    static func dismantleUIViewController(_ controller: UIViewController, coordinator: Coordinator) {
        coordinator.shown?.dismiss(animated: false)
    }

    @MainActor final class Coordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
        fileprivate var viewer: ComposerViewer
        fileprivate private(set) var shown: QLPreviewController?
        private var pages: [Page] = []
        private var drawings: [String: URL] = [:]
        private let folder = FileManager.default.temporaryDirectory.appending(path: "composer-viewer")

        init(_ viewer: ComposerViewer) { self.viewer = viewer }

        func show(_ id: String, over controller: UIViewController) {
            guard shown == nil else { return }
            // Left behind when the app was ended with the viewer open.
            try? FileManager.default.removeItem(at: folder)
            pages = viewer.items.filter(\.canOpen).map { Page($0, url: copy($0)) }
            let shown = QLPreviewController()
            shown.dataSource = self
            shown.delegate = self
            shown.currentPreviewItemIndex = pages.firstIndex { $0.id == id } ?? 0
            self.shown = shown
            // The photos panel may be open, and a controller presents only one thing.
            var top = controller
            while let next = top.presentedViewController { top = next }
            top.present(shown, animated: true)
        }

        /// The viewer goes by a file's name and its ending, and the composer's own files have neither.
        /// It takes no room: the system copies a file only once one of the two changes.
        private func copy(_ item: ComposerItem) -> URL? {
            guard let file = viewer.url(item) else { return nil }
            let place = folder.appending(path: item.id)
            var name = AttachmentPolicy.safeName(item.name)
            let type = UTType(filenameExtension: (name as NSString).pathExtension)
            if item.mimeType.hasPrefix("text/"), type?.conforms(to: .text) != true {
                name += ".txt"
            } else if type == nil, let ending = UTType(mimeType: item.mimeType)?.preferredFilenameExtension {
                name += ".\(ending)"
            }
            do {
                try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
                try FileManager.default.copyItem(at: file, to: place.appending(path: name))
                return place.appending(path: name)
            } catch { return nil }
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { pages.count }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            pages[index]
        }

        func previewController(_ controller: QLPreviewController,
                               editingModeFor previewItem: any QLPreviewItem) -> QLPreviewItemEditingMode {
            (previewItem as? Page)?.canDraw == true ? .createCopy : .disabled
        }

        func previewController(_ controller: QLPreviewController, didSaveEditedCopyOf previewItem: any QLPreviewItem,
                               at modifiedContentsURL: URL) {
            guard let page = previewItem as? Page else { return }
            // The viewer's own copy lasts only during this call.
            let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
                .appendingPathExtension(modifiedContentsURL.pathExtension)
            guard (try? FileManager.default.copyItem(at: modifiedContentsURL, to: file)) != nil else { return }
            // It can also save while it closes, and be done only after that.
            guard shown != nil else { return viewer.drawn(page.id, file) }
            if let before = drawings.updateValue(file, forKey: page.id) {
                try? FileManager.default.removeItem(at: before)
            }
            page.previewItemURL = file
        }

        /// Without this a swipe down doesn't close a viewer that stands over SwiftUI.
        func previewController(_ controller: QLPreviewController, transitionViewFor item: any QLPreviewItem) -> UIView? {
            controller.isBeingDismissed ? controller.view : nil
        }

        func previewControllerDidDismiss(_ controller: QLPreviewController) {
            shown = nil
            viewer.open = nil
            for (id, file) in drawings { viewer.drawn(id, file) }
            drawings = [:]
            try? FileManager.default.removeItem(at: folder)
        }
    }

    nonisolated final class Page: NSObject, QLPreviewItem {
        let id: String
        let canDraw: Bool
        let previewItemTitle: String?
        var previewItemURL: URL?

        init(_ item: ComposerItem, url: URL?) {
            id = item.id
            canDraw = item.kind == .photo
            previewItemTitle = item.title
            previewItemURL = url
        }
    }
}
