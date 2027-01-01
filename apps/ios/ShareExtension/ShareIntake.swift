import QuickLookThumbnailing
import SwiftUI
import UniformTypeIdentifiers
import ZerosCore

/// Reads what the other app shares. Each file is copied from disk to disk, since iOS ends an extension that takes about
/// 120 MB of memory, and a film alone can be 500 MB.
@Observable
final class ShareIntake {
    /// The files, each named by its item's id. In the end the whole folder moves into the inbox.
    let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private(set) var pictures: [ComposerItem.ID: UIImage] = [:]

    /// Every file has its tile at once, in order, and is read by itself: a film that has to come down from iCloud first
    /// doesn't hold up the others.
    func read(_ providers: [NSItemProvider], into share: ComposerShare) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var text: [NSItemProvider] = []
        for provider in providers {
            if Self.kind(provider) == .file { add(provider, to: share) }
            else { text.append(provider) }
        }
        guard !text.isEmpty else { return }
        share.reading += 1
        Task {
            defer { share.reading -= 1 }
            for provider in text {
                if Self.kind(provider) == .link {
                    if let words = await Self.link(provider) { share.add(words: words) }
                } else if let words = await Self.words(provider), SharedInbox.safeWords(words) {
                    add(words, to: share)
                }
            }
        }
    }

    /// Takes one file away, or everything.
    func discard(_ id: ComposerItem.ID? = nil) {
        if let id { pictures[id] = nil }
        try? FileManager.default.removeItem(at: id.map { folder.appending(path: $0) } ?? folder)
    }

    private static func newID() -> String { "att-" + UUID().uuidString.lowercased() }

    // MARK: Words

    private enum Kind { case file, link, words }

    /// A text file is a file; words you marked, which come in several formats, are words. A picture from a web page
    /// also says where it is from, and is a picture.
    private static func kind(_ provider: NSItemProvider) -> Kind {
        let types = provider.registeredContentTypes
        func has(_ type: UTType) -> Bool { types.contains { $0.conforms(to: type) } }
        if has(.fileURL) || has(.image) || has(.audiovisualContent) || has(.pdf) { return .file }
        if has(.url) { return .link }
        return has(.plainText) ? .words : .file
    }

    private static func link(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: URL.self) { @Sendable link, _ in
                done.resume(returning: link?.absoluteString)
            }
        }
    }

    private static func words(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: String.self) { @Sendable words, _ in done.resume(returning: words) }
        }
    }

    /// Words stand in the field, and more than fit there become a tile, as when you paste them.
    private func add(_ words: String, to share: ComposerShare) {
        let id = Self.newID(), bytes = Data(words.utf8)
        guard words.unicodeScalars.count > AttachmentPolicy.maxPastedCharacters,
              (try? bytes.write(to: folder.appending(path: id))) != nil else { return share.add(words: words) }
        let time = Calendar.current.dateComponents([.hour, .minute, .second], from: Date())
        let name = String(format: "Pasted text %02d.%02d.%02d.txt", time.hour ?? 0, time.minute ?? 0, time.second ?? 0)
        let lines = words.split(separator: "\n", omittingEmptySubsequences: false).count
        share.add(ComposerItem(id: id, kind: .pastedText, name: name,
                               detail: lines == 1 ? String(localized: "1 line") : String(localized: "\(lines) lines"),
                               mimeType: "text/plain", size: bytes.count, file: id, state: .waiting))
    }

    // MARK: Files

    private func add(_ provider: NSItemProvider, to share: ComposerShare) {
        let type = Self.type(provider), id = Self.newID()
        let name = type == .image ? "Photo.png" : ComposerProvider.name(provider)
        // A refused one is refused before any of it is read.
        guard SharedInbox.safeWords(name) else { return }
        let allowed = AttachmentPolicy.verdict(name: name, mimeType: type?.preferredMIMEType, size: 0) == .allowed
        share.add(Self.item(id, name, type, size: 0, allowed ? .preparing : .notAllowed))
        guard allowed else { return }
        Task {
            // A removed tile may finish reading after Send moved the folder.
            let part = URL.temporaryDirectory.appending(path: id)
            defer { try? FileManager.default.removeItem(at: part) }
            let place = folder.appending(path: id)
            guard let copy = await Self.copy(provider, type, to: part) else {
                share.update(Self.item(id, name, type, size: 0, .notFound))
                return
            }
            // What was read has an ending; the name from the other app may lack one.
            let read = UTType(filenameExtension: copy.ending) ?? type
            let full = copy.name ?? (name as NSString).deletingPathExtension + "." + copy.ending
            guard SharedInbox.safeWords(full) else {
                share.remove(id)
                return discard(id)
            }
            let state: ComposerItem.State = switch AttachmentPolicy.verdict(
                name: full, mimeType: read?.preferredMIMEType, size: copy.size) {
            case .allowed: .waiting
            case .tooLarge: .tooLarge
            case .notAllowed: .notAllowed
            }
            guard share.items.contains(where: { $0.id == id }) else { return }
            if state == .waiting, rename(part.path, place.path) != 0 {
                share.update(Self.item(id, full, read, size: 0, .notFound))
                return
            }
            share.update(Self.item(id, full, read, size: copy.size, state))
            if state == .waiting, let read, read.conforms(to: .image) || read.conforms(to: .movie) {
                let image = await Self.picture(of: place, read)
                if share.items.contains(where: { $0.id == id }) { pictures[id] = image }
            }
        }
    }

    private static func item(_ id: String, _ name: String, _ type: UTType?, size: Int,
                             _ state: ComposerItem.State) -> ComposerItem {
        let kind: ComposerItem.Kind = type?.conforms(to: .image) == true ? .photo
            : type?.conforms(to: .movie) == true ? .video : .file
        return ComposerItem(id: id, kind: kind, name: name,
                            detail: size > 0 ? Int64(size).formatted(.byteCount(style: .file)) : "",
                            mimeType: type?.preferredMIMEType ?? "application/octet-stream", size: size,
                            file: state == .waiting ? id : nil, state: state)
    }

    /// The format to read. A file's address only says where it lies, so it counts only when there is nothing else.
    private static func type(_ provider: NSItemProvider) -> UTType? {
        let type = ComposerProvider.type(provider)
        guard type?.conforms(to: .url) == true else { return type }
        return provider.registeredContentTypes.first {
            $0.conforms(to: .data) && !$0.conforms(to: .url) && !$0.isDynamic
        }
    }

    nonisolated private struct Copy: Sendable {
        /// Nil for a file that iOS made for us, whose name says nothing.
        var name: String?
        let ending: String
        let size: Int
    }

    /// Nil when the other app couldn't give it.
    private static func copy(_ provider: NSItemProvider, _ type: UTType?, to place: URL) async -> Copy? {
        // A picture that says no more than "image" never was a file: a screenshot you just took, for one.
        guard let type, type != .image else { return await copyItem(provider, type ?? .fileURL, to: place) }
        return await withCheckedContinuation { done in
            _ = provider.loadFileRepresentation(for: type, openInPlace: false) { @Sendable file, _, _ in
                // The file is gone when this returns.
                done.resume(returning: file.flatMap { keep($0, at: place) })
            }
        }
    }

    /// What is handed over as an object: a picture in memory, or a file's address.
    private static func copyItem(_ provider: NSItemProvider, _ type: UTType, to place: URL) async -> Copy? {
        await withCheckedContinuation { done in
            provider.loadItem(forTypeIdentifier: type.identifier) { @Sendable item, _ in
                switch item {
                case let file as URL:
                    var copy = keep(file, at: place)
                    copy?.name = file.lastPathComponent
                    done.resume(returning: copy)
                case let picture as UIImage: done.resume(returning: keep(picture.pngData(), at: place))
                default: done.resume(returning: keep(item as? Data, at: place))
                }
            }
        }
    }

    /// The copy shares the original's room on disk.
    nonisolated private static func keep(_ file: URL, at place: URL) -> Copy? {
        guard file.isFileURL else { return nil }
        let mayRead = file.startAccessingSecurityScopedResource()
        defer { if mayRead { file.stopAccessingSecurityScopedResource() } }
        guard (try? AttachmentFile(file)) != nil,
              (try? FileManager.default.copyItem(at: file, to: place)) != nil,
              let size = try? AttachmentFile(place).size else {
            try? FileManager.default.removeItem(at: place)
            return nil
        }
        return Copy(ending: file.pathExtension, size: size)
    }

    nonisolated private static func keep(_ picture: Data?, at place: URL) -> Copy? {
        guard let picture, (try? picture.write(to: place)) != nil else { return nil }
        return Copy(ending: "png", size: picture.count)
    }

    /// Made by iOS outside this extension's memory, for a film from its first picture.
    private static func picture(of file: URL, _ type: UTType) async -> UIImage? {
        let side = ComposerSize.tile * 3
        let request = QLThumbnailGenerator.Request(fileAt: file, size: CGSize(width: side, height: side), scale: 3,
                                                   representationTypes: .thumbnail)
        // Its name here has no ending to tell it by.
        request.contentType = type
        return await withCheckedContinuation { done in
            QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { @Sendable picture, _ in
                done.resume(returning: picture?.uiImage)
            }
        }
    }
}
