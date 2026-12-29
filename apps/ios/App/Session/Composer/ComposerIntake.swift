import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import ZerosCore

/// Turns what you pick, drop, paste or photograph into a file on this iPhone that can go to the workspace.
nonisolated enum ComposerIntake {
    /// What agents read as it is. Every other picture becomes a JPEG.
    private static let kept: [UTType] = [.png, .jpeg, .gif, .webP]
    /// The longer side of a picture that is written anew.
    private static let longest = 4096

    static func size(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }

    static func newID() -> String { UUID().uuidString.lowercased() }

    /// A tile for one that is still being read.
    static func waiting(_ id: String, name: String, type: UTType?) -> ComposerItem {
        let kind: ComposerItem.Kind = type.map { $0.conforms(to: .image) ? .photo : $0.conforms(to: .movie) ? .video : .file } ?? .file
        return ComposerItem(id: id, kind: kind, name: name, detail: "", mimeType: type?.preferredMIMEType ?? "application/octet-stream",
                            size: 0)
    }

    /// The kind to read when it is words or a link and no file: they go into the sentence.
    static func words(in provider: NSItemProvider) -> UTType? {
        guard provider.suggestedName == nil else { return nil }
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        guard !types.contains(where: { $0.conforms(to: .image) || $0.conforms(to: .movie) || $0.conforms(to: .fileURL) }) else {
            return nil
        }
        // An address says more than its page's title, which comes along as words.
        return [UTType.url, .utf8PlainText, .plainText].first(where: types.contains)
    }

    /// The system takes its file away after the call it came in.
    static func keep(_ url: URL) throws -> URL {
        let folder = URL.temporaryDirectory.appending(path: "Picked-" + UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let copy = folder.appending(path: url.lastPathComponent)
        do {
            try FileManager.default.copyItem(at: url, to: copy)
            return copy
        } catch {
            letGo(copy)
            throw error
        }
    }

    static func letGo(_ url: URL) { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

    enum Source: Sendable {
        case data(Data)
        case file(AttachmentFile)

        func save(_ id: String, into files: AttachmentFiles, of chat: ChatCacheKey) async throws {
            #if DEBUG
            if FixtureTransport.photoWriteFails.withLock({ full in defer { full = false }; return full }) {
                throw CocoaError(.fileWriteOutOfSpace)
            }
            #endif
            switch self {
            case .data(let data): try await files.write(data, as: id, in: chat)
            case .file(let file): try await files.copy(file, as: id, in: chat)
            }
        }
    }

    /// Copies the file into the chat's own folder. The tile it answers with goes up, or says why it can't.
    @concurrent static func read(_ url: URL, id: String, name: String, into files: AttachmentFiles,
                                 of chat: ChatCacheKey,
                                 onFull: (@MainActor @Sendable (ComposerItem, Source) -> Void)? = nil) async -> ComposerItem {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey])
        let type = type(of: url, name: name), mimeType = type?.preferredMIMEType ?? "application/octet-stream"
        func item(_ kind: ComposerItem.Kind, _ state: ComposerItem.State, name: String = name, mimeType: String = mimeType,
                  size: Int) -> ComposerItem {
            ComposerItem(id: id, kind: kind, name: name, detail: Self.size(size), mimeType: mimeType, size: size,
                         file: state == .waiting ? id : nil, state: state)
        }
        let bytes = values?.fileSize ?? 0
        guard values != nil else { return item(.file, .notFound, size: 0) }
        guard values?.isDirectory != true else { return item(.file, .notAllowed, size: 0) }
        switch AttachmentPolicy.verdict(name: name, mimeType: mimeType, size: bytes) {
        case .allowed: break
        case .notAllowed: return item(.file, .notAllowed, size: bytes)
        case .tooLarge: return item(.file, .tooLarge, size: bytes)
        }
        do {
            let picture = type?.conforms(to: .image) == true ? Self.picture(at: url, name: name) : nil
            let kind: ComposerItem.Kind = picture != nil ? .photo : type?.conforms(to: .movie) == true ? .video : .file
            let ready = item(kind, .waiting, name: picture?.name ?? name, mimeType: picture?.mimeType ?? mimeType,
                             size: picture?.data?.count ?? bytes)
            let source: Source
            if let data = picture?.data { source = .data(data) }
            else { source = .file(try AttachmentFile(url)) }
            do {
                try await source.save(id, into: files, of: chat)
                return ready
            } catch where GRDBChatCache.storageFailure(error) && onFull != nil {
                await onFull?(ready, source)
                return item(kind, .preparing, size: bytes)
            }
        } catch AttachmentFilesError.tooLarge {
            return item(.file, .tooLarge, size: bytes)
        } catch AttachmentFilesError.notAFile {
            return item(.file, .notAllowed, size: bytes)
        } catch {
            return item(.file, .notFound, size: bytes)
        }
    }

    /// The same for bytes that never were a file: a photo from the camera, a long pasted text.
    @concurrent static func read(_ data: Data, id: String, kind: ComposerItem.Kind, name: String, label: String? = nil,
                                 detail: String? = nil, mimeType: String, group: CloudPromptSegmentGroupName? = nil,
                                 into files: AttachmentFiles, of chat: ChatCacheKey,
                                 onFull: (@MainActor @Sendable (ComposerItem, Data) -> Void)? = nil) async -> ComposerItem {
        var item = ComposerItem(id: id, kind: kind, name: name, label: label, detail: detail ?? size(data.count),
                                mimeType: mimeType, size: data.count, file: id, group: group, state: .waiting)
        do {
            try await Source.data(data).save(id, into: files, of: chat)
        } catch {
            if GRDBChatCache.storageFailure(error), let onFull {
                await onFull(item, data)
                item.state = .preparing
                item.file = nil
                return item
            }
            item.file = nil
            item.state = .notFound
        }
        return item
    }

    /// By its name's ending. ".ts" means a video there, and nearly always it is a program's text.
    private static func type(of url: URL, name: String) -> UTType? {
        let ending = (name as NSString).pathExtension
        let type = UTType(filenameExtension: ending.isEmpty ? url.pathExtension : ending)
        guard ["ts", "mts", "cts"].contains(ending.lowercased()) else { return type }
        guard let file = try? FileHandle(forReadingFrom: url) else { return type }
        defer { try? file.close() }
        // Such a video repeats this byte every 188.
        let start = (try? file.read(upToCount: 189)) ?? Data()
        return start.count == 189 && start.first == 0x47 && start.last == 0x47 ? type : .plainText
    }

    private struct Picture {
        let name: String
        let mimeType: String
        /// Nil when the file can go as it is.
        var data: Data?
    }

    /// Without the place it was taken at. Nil for one that iOS can't read as a picture, such as an SVG: it goes as a file.
    private static func picture(at url: URL, name: String) -> Picture? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              properties[kCGImagePropertyPixelWidth] != nil else { return nil }
        let exif = properties[kCGImagePropertyExifDictionary] as? [CFString: Any]
        // iOS writes this into every screenshot, whose name is only a number.
        let isScreenshot = exif?[kCGImagePropertyExifUserComment] as? String == "Screenshot"
        let stem = isScreenshot ? "Screenshot" : (name as NSString).deletingPathExtension
        if kept.contains(type) {
            var picture = Picture(name: named(stem, name, type), mimeType: type.preferredMIMEType ?? "image/png")
            guard properties[kCGImagePropertyGPSDictionary] != nil else { return picture }
            picture.data = withoutPlace(source, type)
            if picture.data != nil { return picture }
        }
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: longest,
        ] as CFDictionary) else { return nil }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return Picture(name: (stem.isEmpty ? "Photo" : stem) + ".jpg", mimeType: "image/jpeg", data: data as Data)
    }

    /// Its own ending where that is right, or else the one that fits what is inside.
    private static func named(_ stem: String, _ name: String, _ type: UTType) -> String {
        let ending = (name as NSString).pathExtension
        let fits = UTType(filenameExtension: ending) == type
        return (stem.isEmpty ? "Photo" : stem) + "." + (fits ? ending : type.preferredFilenameExtension ?? ending)
    }

    /// The same picture, not packed again.
    private static func withoutPlace(_ source: CGImageSource, _ type: UTType) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString,
                                                                 CGImageSourceGetCount(source), nil),
              CGImageDestinationCopyImageSource(destination, source, [kCGImageMetadataShouldExcludeGPS: true] as CFDictionary, nil),
              let written = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(written, 0, nil) as? [CFString: Any],
              properties[kCGImagePropertyGPSDictionary] == nil else { return nil }
        return data as Data
    }
}

/// One from Apple's picker, as the file it is.
nonisolated struct ComposerPicked: Transferable {
    let url: URL?

    private init(_ url: URL) throws {
        do { self.url = try ComposerIntake.keep(url) }
        catch where GRDBChatCache.storageFailure(error) { self.url = nil }
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { try ComposerPicked($0.file) }
        FileRepresentation(importedContentType: .movie) { try ComposerPicked($0.file) }
    }
}

extension ComposerModel {
    /// A successful pick counts once, when the file joins the field. Reopening a saved tile never comes here.
    private func holdPicked(_ item: ComposerItem, flies: Bool = false) -> Bool {
        guard hold(item, flies: flies) else { return false }
        inserted()
        return true
    }

    /// Dropped or pasted. The system hands them over only during this call. Answers with one id for each, in order;
    /// an empty one stands for words, which go to the cursor, and for what didn't fit in.
    @discardableResult func add(_ providers: [NSItemProvider], flies: Bool = false) -> [String] {
        var left = 0
        let ids = providers.map { provider -> String in
            if let type = ComposerIntake.words(in: provider) {
                provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                    guard let words = data.map({ String(decoding: $0, as: UTF8.self) }), !words.isEmpty else { return }
                    Task { @MainActor in self.addWords(words) }
                }
                return ""
            }
            let id = ComposerIntake.newID(), type = ComposerProvider.type(provider), name = ComposerProvider.name(provider)
            guard holdPicked(ComposerIntake.waiting(id, name: name, type: type), flies: flies) else {
                left += 1
                return ""
            }
            provider.loadFileRepresentation(forTypeIdentifier: (type ?? .data).identifier) { url, _ in
                let copy = url.flatMap { try? ComposerIntake.keep($0) }
                Task { @MainActor in await self.read(copy, id: id, name: name) }
            }
            return id
        }
        if left > 0 { note = .leftOut(left) }
        return ids
    }

    /// Files from Apple's browser.
    func add(_ urls: [URL]) {
        let left = urls.count - room
        for url in urls.prefix(room) {
            let id = ComposerIntake.newID(), name = url.lastPathComponent
            guard holdPicked(ComposerIntake.waiting(id, name: name, type: UTType(filenameExtension: url.pathExtension))) else { break }
            Task { place(await ComposerIntake.read(url, id: id, name: name, into: files, of: key, onFull: keepSource)) }
        }
        if left > 0 { note = .leftOut(left) }
    }

    func add(camera photo: Data) {
        let id = ComposerIntake.newID()
        guard holdPicked(ComposerIntake.waiting(id, name: "Photo.jpg", type: .jpeg)) else {
            note = .leftOut(1)
            return
        }
        Task {
            place(await ComposerIntake.read(photo, id: id, kind: .photo, name: "Photo.jpg", mimeType: "image/jpeg",
                                            into: files, of: key, onFull: keepBytes))
        }
    }

    #if DEBUG
    func pickLocalPhoto() {
        let id = ComposerIntake.newID()
        guard holdPicked(ComposerIntake.waiting(id, name: "Photo.jpg", type: .jpeg)) else { return }
        Task {
            let url = URL.temporaryDirectory.appending(path: "Picked-" + id).appending(path: "Photo.jpg")
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let photo = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).jpegData(withCompressionQuality: 1) { _ in }
            try? photo.write(to: url)
            await read(url, id: id, name: "Photo.jpg")
        }
    }

    /// The picker completes without a local copy only after Send is tapped.
    func pickMissingPhoto() {
        let id = ComposerIntake.newID()
        guard holdPicked(ComposerIntake.waiting(id, name: "Photo.jpg", type: .jpeg)) else { return }
        Task {
            for await _ in FixtureTransport.photoGate.stream {}
            await read(nil, id: id, name: "Photo")
        }
    }
    #endif

    /// What is ticked in the photos panel: these tiles, while they are there.
    var photos: [PhotosPickerItem] {
        get { items.compactMap { picked[$0.id] } }
        set {
            for (id, photo) in picked where !newValue.contains(photo) {
                picked[id] = nil
                remove(id)
            }
            let known = Set(picked.values), new = newValue.filter { !known.contains($0) }
            for (index, photo) in new.enumerated() {
                let id = ComposerIntake.newID(), type = photo.supportedContentTypes.first
                let isVideo = type?.conforms(to: .movie) == true
                guard holdPicked(ComposerIntake.waiting(id, name: isVideo ? "Video.mov" : "Photo.jpg", type: type)) else {
                    note = .leftOut(new.count - index)
                    break
                }
                picked[id] = photo
                Task { await loadPhoto(id) }
            }
        }
    }

    private func loadPhoto(_ id: String) async {
        guard let photo = picked[id] else { return }
        do {
            if let picked = try await photo.loadTransferable(type: ComposerPicked.self) {
                guard let url = picked.url else { throw CocoaError(.fileWriteOutOfSpace) }
                return await read(url, id: id, name: url.lastPathComponent)
            }
        } catch where GRDBChatCache.storageFailure(error) {
            // Photos could not even make its first temporary copy. Ask for the same selection on retry.
            return keepForRetry(id) { await $0.loadPhoto(id) }
        } catch {}
        await read(nil, id: id, name: "Photo")
    }

    private func read(_ copy: URL?, id: String, name: String) async {
        guard let copy else {
            place(ComposerItem(id: id, kind: .file, name: name, detail: "", mimeType: "application/octet-stream", size: 0,
                               state: .notFound))
            return
        }
        place(await ComposerIntake.read(copy, id: id, name: name, into: files, of: key, onFull: keepSource))
        ComposerIntake.letGo(copy)
    }

    /// Words from elsewhere: into the sentence, or as a tile when there are too many.
    func addWords(_ words: String) {
        if words.utf16.count > AttachmentPolicy.maxPastedCharacters { addPasted(words) }
        else if !words.isEmpty { insert(ComposerText(words)); inserted() }
    }

    /// More text than fits in the field.
    func addPasted(_ words: String, at date: Date = .now) {
        let item = Self.pastedItem(words, at: date)
        addText(words, kind: .pastedText, name: item.name, detail: item.detail)
    }

    static func pastedItem(_ words: String, at date: Date) -> ComposerItem {
        let name = "Pasted text " + date.formatted(Date.VerbatimFormatStyle(
            format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)).\(minute: .twoDigits).\(second: .twoDigits)",
            timeZone: .current, calendar: .current)) + ".txt"
        let lines = words.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
        let id = ComposerIntake.newID()
        return ComposerItem(id: id, kind: .pastedText, name: name, detail: String(localized: "\(lines) lines"),
                            mimeType: "text/plain", size: words.utf8.count, file: id, state: .waiting)
    }

    /// Words of an answer that you marked.
    func addQuote(_ words: String, answer: String? = nil, at date: Date = .now) {
        let line = words.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let stamp = date.formatted(Date.ISO8601FormatStyle(timeZone: .current).year().month().day()
            .time(includingFractionalSeconds: false)).replacing(":", with: "-").replacing("T", with: "_")
        addText(words, kind: .quote, name: "chat-selection-\(stamp).txt", label: "“\(line.prefix(120))”",
                detail: String(localized: "Quote from this chat"),
                quote: answer.map { ComposerItem.Quote(chatID: key.chatID, answerID: $0) })
    }

    func addText(_ words: String, kind: ComposerItem.Kind, name: String, label: String? = nil, detail: String,
                 mimeType: String = "text/plain", quote: ComposerItem.Quote? = nil) {
        let id = ComposerIntake.newID()
        var tile = ComposerItem(id: id, kind: kind, name: name, label: label, detail: detail, mimeType: mimeType, size: 0)
        tile.quote = quote
        guard holdPicked(tile) else {
            note = .leftOut(1)
            return
        }
        Task {
            var item = await ComposerIntake.read(Data(words.utf8), id: id, kind: kind, name: name, label: label, detail: detail,
                                                 mimeType: mimeType, into: files, of: key, onFull: keepBytes)
            item.quote = quote
            place(item)
        }
    }

    /// Add again to stage a newer copy of the same conversation.
    func addReview(_ comment: ReviewComment, reference: ReviewComment.Reference, label: String, detail: String) {
        let previous = items.first {
            $0.review?.id == reference.id && $0.review?.number == reference.number && $0.review?.repository == reference.repository
        }
        var tile = ComposerItem(id: ComposerIntake.newID(), kind: .comment, name: comment.fileName(number: reference.number),
                                label: label, detail: detail, mimeType: "text/markdown", size: 0)
        tile.review = reference
        guard previous.map({ replaceReview($0.id, with: tile) }) ?? hold(tile) else {
            note = .leftOut(1)
            return
        }
        Task { place(await Self.reviewFile(comment, reference, tile, files, key)) }
    }

    @concurrent private nonisolated static func reviewFile(_ comment: ReviewComment, _ reference: ReviewComment.Reference,
                                                           _ tile: ComposerItem, _ files: AttachmentFiles, _ key: ChatCacheKey) async -> ComposerItem {
        let words = comment.document(repository: reference.repository, number: reference.number, reading: ReviewRow.visibleBody)
        var item = await ComposerIntake.read(Data(words.utf8), id: tile.id, kind: .comment, name: tile.name, label: tile.label,
                                             detail: tile.detail, mimeType: tile.mimeType, into: files, of: key)
        item.review = reference
        if item.file != nil {
            do { try await files.saveReview(comment, item: item, in: key) }
            catch { item.state = .notFound }
        }
        return item
    }

    /// Another chat: what was said in it, read from the server. `page` asks for one part of it.
    func addChat(_ id: String, title: String?, firstPrompt: String?, folder: String?, messageCount: Int?,
                 page: @escaping @Sendable (CloudHistoryRequest) async throws -> TranscriptRange) {
        let label = ChatTranscriptDocument.label(title: title, firstPrompt: firstPrompt)
        let tile = ComposerItem(id: ComposerIntake.newID(), kind: .chat, name: label, label: label,
                                detail: String(localized: "Chat"), mimeType: "text/plain", size: 0)
        guard holdPicked(tile) else {
            note = .leftOut(1)
            return
        }
        Task {
            do {
                var pages = ChatTranscriptPages(chatID: id, messageCount: messageCount)
                while let next = pages.next {
                    try pages.take(try await page(next))
                    // You took it away meanwhile.
                    guard items.contains(where: { $0.id == tile.id }) else { return }
                }
                let read = pages
                guard let document = await Self.document(title, firstPrompt, folder, read) else {
                    remove(tile.id)
                    note = .words(String(localized: "No answers in that chat yet."))
                    return
                }
                place(await ComposerIntake.read(Data(document.text.utf8), id: tile.id, kind: .chat, name: document.fileName,
                                                label: label, detail: tile.detail, mimeType: "text/plain", into: files, of: key))
            } catch {
                remove(tile.id)
                note = .words(String(localized: "Couldn’t read that chat. Try again."))
            }
        }
    }

    @concurrent private nonisolated static func document(_ title: String?, _ firstPrompt: String?, _ folder: String?,
                                                         _ pages: ChatTranscriptPages) async -> ChatTranscriptDocument? {
        ChatTranscriptDocument(title: title, firstPrompt: firstPrompt, folder: folder, rows: pages.rows,
                               isComplete: pages.isComplete)
    }

    /// A video's moments as pictures right behind it, as on the Mac, since agents can't watch it.
    func usePictures(of id: String) {
        guard let video = items.first(where: { $0.id == id }), let url = url(of: video) else { return }
        Task {
            let pictures = await ComposerFilm.pictures(of: video, at: url)
            guard !pictures.isEmpty, items.contains(where: { $0.id == id }) else {
                if pictures.isEmpty { note = .words(String(localized: "No pictures could be made from this video.")) }
                return
            }
            let group = CloudPromptSegmentGroupName(id: "group-" + ComposerIntake.newID(), name: VideoMoments.groupName(video.name))
            var made: [ComposerItem] = []
            for picture in pictures.prefix(room) {
                made.append(await ComposerIntake.read(picture.data, id: ComposerIntake.newID(),
                                                      kind: picture.mimeType.hasPrefix("image/") ? .photo : .file,
                                                      name: picture.name, mimeType: picture.mimeType, group: group,
                                                      into: files, of: key))
            }
            add(made, behind: id)
            if pictures.count > made.count { note = .leftOut(pictures.count - made.count) }
        }
    }
}
