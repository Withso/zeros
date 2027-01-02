import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import ZerosCore

/// A photo or file in the composer, from the moment it is picked until the message is saved.
nonisolated struct DraftAttachment: Identifiable, Equatable, Sendable {
    enum State: Equatable, Sendable {
        case preparing
        case ready(PromptAttachment)
        /// Prepared, but the message has no room for it (8 MB or 100 attachments). It stays out of the message and
        /// comes back in if something else is removed.
        case wontFit(PromptAttachment)
        /// The file is too large to read. It stays out of the message.
        case tooLarge
        /// Not a photo or a text file. It stays out of the message.
        case unsupported
        /// It couldn't be read. Nothing sends until it is removed.
        case failed
    }

    let id: String
    var name: String
    var state: State
    /// A small JPEG for the thumbnail.
    var preview: Data?

    var ready: PromptAttachment? { if case .ready(let attachment) = state { attachment } else { nil } }
    var prepared: PromptAttachment? {
        switch state {
        case .ready(let attachment), .wontFit(let attachment): attachment
        case .preparing, .tooLarge, .unsupported, .failed: nil
        }
    }
    /// Still preparing, or unreadable: the message waits until it is ready or removed.
    var canSend: Bool {
        switch state {
        case .preparing, .failed: false
        case .ready, .wontFit, .tooLarge, .unsupported: true
        }
    }
}

/// Turns picked photos and files into what a message can carry.
nonisolated enum AttachmentImport {
    /// Long edge in pixels. Agents downscale larger images anyway, and it keeps several photos within one request.
    static let maxPixels = 1568
    /// A text file must also fit the request; this only stops reading a huge file into memory.
    static let maxTextBytes = 2 * 1024 * 1024
    /// An image file from Files is downscaled before it is sent; this only stops reading a huge file into memory.
    static let maxImageFileBytes = 64 * 1024 * 1024

    /// A JPEG of at most `maxPixels` on the long edge. Location and other metadata are not copied.
    static func image(_ data: Data, name: String, id: String) -> (PromptAttachment, preview: Data?)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = thumbnail(source, maxPixels: maxPixels),
              let encoded = jpeg(image, quality: 0.8) else { return nil }
        let base = (name as NSString).deletingPathExtension
        let attachment = PromptAttachment(id: id, name: (base.isEmpty ? "Photo" : base) + ".jpg",
                                          content: .image(encoded, mimeType: "image/jpeg"))
        return (attachment, thumbnail(source, maxPixels: 180).flatMap { jpeg($0, quality: 0.7) })
    }

    /// A UTF-8 text file, or nil for anything else.
    static func text(_ data: Data, name: String, id: String) -> PromptAttachment? {
        guard data.count <= maxTextBytes, let text = String(data: data, encoding: .utf8), !text.contains("\u{0}") else { return nil }
        return PromptAttachment(id: id, name: name, content: .text(text))
    }

    /// Reads a file from the Files picker.
    static func file(_ url: URL, id: String, suggestedName: String? = nil, picture: Bool = false) -> DraftAttachment {
        let name = suggestedName ?? url.lastPathComponent
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let type = UTType(filenameExtension: url.pathExtension)
        if picture || type?.conforms(to: .image) == true {
            let data: Data
            switch read(url, limit: maxImageFileBytes) {
            case .data(let read): data = read
            case .tooLarge: return DraftAttachment(id: id, name: name, state: .tooLarge)
            case .failed: return DraftAttachment(id: id, name: name, state: .failed)
            }
            guard case let (attachment, preview)? = image(data, name: name, id: id) else {
                return DraftAttachment(id: id, name: name, state: .unsupported)
            }
            return DraftAttachment(id: id, name: attachment.name, state: .ready(attachment), preview: preview)
        }
        let data: Data
        switch read(url, limit: maxTextBytes) {
        case .data(let read): data = read
        case .tooLarge: return DraftAttachment(id: id, name: name, state: .tooLarge)
        case .failed: return DraftAttachment(id: id, name: name, state: .failed)
        }
        guard let attachment = text(data, name: name, id: id) else { return DraftAttachment(id: id, name: name, state: .unsupported) }
        return DraftAttachment(id: id, name: name, state: .ready(attachment))
    }

    enum Read: Equatable { case data(Data), tooLarge, failed }

    /// Reads a regular file of at most `limit` bytes. It is opened once, without following a link, and checked and
    /// read through that one descriptor, so the file can't be swapped or grow between the check and the read.
    static func read(_ url: URL, limit: Int) -> Read {
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW)
        guard descriptor >= 0 else { return .failed }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return .failed }
        guard info.st_size <= Int64(limit) else { return .tooLarge }
        guard let data = try? handle.read(upToCount: limit + 1) else { return .failed }
        let read = data ?? Data()
        return read.count > limit ? .tooLarge : .data(read)
    }

    private static func thumbnail(_ source: CGImageSource, maxPixels: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ] as CFDictionary)
    }

    private static func jpeg(_ image: CGImage, quality: Double) -> Data? {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? output as Data : nil
    }
}

/// A composer that carries photos and files with its text: Home's for a new workspace. A chat's is `ComposerModel`.
@MainActor protocol AttachmentComposer: AnyObject, Sendable {
    var attachments: [DraftAttachment] { get set }
    var pickerDestination: ComposerModel? { get }
    /// The text the attachments must fit beside in one message.
    var composedText: String { get }
    /// Where a photo or file this composer started reading lands once it is read: here, unless it moved on.
    func imported(_ attachment: DraftAttachment)
}

extension AttachmentComposer {
    var pickerDestination: ComposerModel? { nil }

    func imported(_ attachment: DraftAttachment) { place(attachment) }

    /// Puts a prepared attachment in its place, then rechecks what fits.
    func place(_ attachment: DraftAttachment) {
        guard let index = attachments.firstIndex(where: { $0.id == attachment.id }) else { return }
        attachments[index] = attachment
        refit()
    }

    func removeAttachment(_ id: String) {
        attachments.removeAll { $0.id == id }
        refit()
    }

    /// Marks each prepared attachment ready or won't-fit, in order, against the current text. Runs after every
    /// change, so removing a photo or shortening the text lets a waiting one back in.
    func refit() {
        let indices = attachments.indices.filter { attachments[$0].prepared != nil }
        let fits = PromptAttachment.fitting(indices.compactMap { attachments[$0].prepared }, text: composedText)
        for (index, fit) in zip(indices, fits) {
            guard let prepared = attachments[index].prepared else { continue }
            let state: DraftAttachment.State = fit ? .ready(prepared) : .wontFit(prepared)
            if attachments[index].state != state { attachments[index].state = state }
        }
    }

    /// Begin reading each representation during Paste. The provider owns its URL only
    /// through the callback, so finish the bounded read there, then replace the reserved tile.
    func pasteFiles(_ providers: [NSItemProvider]) {
        for provider in providers {
            let id = ComposerIntake.newID()
            let name = (ComposerProvider.name(provider) as NSString).lastPathComponent
            let type = ComposerProvider.type(provider) ?? .data
            guard !type.conforms(to: .fileURL) else {
                attachments.append(DraftAttachment(id: id, name: name, state: .unsupported))
                continue
            }
            attachments.append(DraftAttachment(id: id, name: name, state: .preparing))
            let picture = type.conforms(to: .image)
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] url, _ in
                let tile = url.map { AttachmentImport.file($0, id: id, suggestedName: name, picture: picture) }
                    ?? DraftAttachment(id: id, name: name, state: .failed)
                Task { @MainActor in self?.imported(tile) }
            }
        }
    }

    func addPhotos(_ items: [PhotosPickerItem]) {
        if let destination = pickerDestination { destination.photos += items; return }
        for item in items {
            let id = UUID().uuidString.lowercased()
            attachments.append(DraftAttachment(id: id, name: String(localized: "Photo"), state: .preparing))
            Task {
                guard let data = try? await item.loadTransferable(type: Data.self) else {
                    imported(DraftAttachment(id: id, name: String(localized: "Photo"), state: .failed))
                    return
                }
                let prepared = await Task.detached(priority: .userInitiated) { AttachmentImport.image(data, name: "Photo", id: id) }.value
                guard case let (attachment, preview)? = prepared else {
                    imported(DraftAttachment(id: id, name: String(localized: "Photo"), state: .unsupported))
                    return
                }
                imported(DraftAttachment(id: id, name: attachment.name, state: .ready(attachment), preview: preview))
            }
        }
    }

    func addCameraPhoto(_ data: Data) {
        if let destination = pickerDestination { destination.add(camera: data); return }
        let id = UUID().uuidString.lowercased()
        attachments.append(DraftAttachment(id: id, name: String(localized: "Photo"), state: .preparing))
        Task {
            #if DEBUG
            await NewSessionTyping.shared?.beforeImport(self)
            #endif
            let prepared = await Task.detached(priority: .userInitiated) { AttachmentImport.image(data, name: "Photo", id: id) }.value
            guard case let (attachment, preview)? = prepared else {
                imported(DraftAttachment(id: id, name: String(localized: "Photo"), state: .failed))
                return
            }
            imported(DraftAttachment(id: id, name: attachment.name, state: .ready(attachment), preview: preview))
        }
    }

    func addFiles(_ urls: [URL]) {
        if let destination = pickerDestination { destination.add(urls); return }
        for url in urls {
            let id = UUID().uuidString.lowercased()
            attachments.append(DraftAttachment(id: id, name: url.lastPathComponent, state: .preparing))
            Task {
                let prepared = await Task.detached(priority: .userInitiated) { AttachmentImport.file(url, id: id) }.value
                imported(prepared)
            }
        }
    }

    /// Puts a queued message's attachments back in the composer.
    func restore(_ restored: [PromptAttachment]) {
        defer { refit() }
        attachments += restored.map { attachment in
            var preview: Data?
            if case .image(let data, _) = attachment.content {
                preview = AttachmentImport.image(data, name: attachment.name, id: attachment.id)?.preview
            }
            return DraftAttachment(id: attachment.id, name: attachment.name, state: .ready(attachment), preview: preview)
        }
    }
}

/// The composer's + menu: photos, the camera and files.
struct AttachmentAddMenu<Composer: AttachmentComposer>: View {
    let composer: Composer
    /// The disc's size: 40pt on the pill, 36pt on the chat's writing card.
    var side: CGFloat = 40
    var plain = false
    /// Grey, in the field of a new session and a new chat.
    var isQuiet = false
    #if DEBUG
    private var fixture: Bool {
        let arguments = ProcessInfo.processInfo.arguments
        return plain && arguments.contains("-fixture-account") && arguments.contains("-fixture-new-attachments")
    }
    #endif
    @State private var choosingPhotos = false
    @State private var importingFiles = false
    @State private var usingCamera = false

    var body: some View {
        Menu {
            Button("Photos", systemImage: "photo.on.rectangle") {
                #if DEBUG
                if fixture {
                    let picture = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFUlEQVR42mP4XxW5YfJTBiB26fwPADcvB+9mZ8Q6AAAAAElFTkSuQmCC"
                    if let data = Data(base64Encoded: picture) { composer.addCameraPhoto(data) }
                    return
                }
                #endif
                choosingPhotos = true
            }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button("Camera", systemImage: "camera") { usingCamera = true }
            }
            Button("Files", systemImage: "folder") {
                #if DEBUG
                if fixture {
                    let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
                    let url = folder.appending(path: "notes.txt")
                    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    try? Data("A short note".utf8).write(to: url)
                    composer.addFiles([url])
                    return
                }
                #endif
                importingFiles = true
            }
        } label: {
            if plain {
                ComposerPlus(isQuiet: isQuiet)
            } else {
                ComposerDisc(image: "lucide-plus", side: side)
            }
        }
        .accessibilityLabel("Add photos or files")
        .accessibilityIdentifier("add-attachment")
        .photosPicker(isPresented: $choosingPhotos, selection: Binding<[PhotosPickerItem]>(
            get: { [] }, set: { items in if !items.isEmpty { composer.addPhotos(items) } }
        ), maxSelectionCount: 10, matching: .images)
        .fileImporter(isPresented: $importingFiles, allowedContentTypes: [.image, .text], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { composer.addFiles(urls) }
        }
        .fullScreenCover(isPresented: $usingCamera) {
            CameraPicker { composer.addCameraPhoto($0) }.ignoresSafeArea()
        }
    }
}

/// Thumbnails above the composer text. Tap × to remove one.
struct AttachmentStrip<Composer: AttachmentComposer>: View {
    let store: Composer
    /// With the chat's own tiles, as on the boards.
    var session = false
    var moving = true
    /// The original messages stay frozen while a start needs a decision.
    var held: [PromptAttachment]?
    private var tiles: [DraftAttachment] {
        guard let held else { return store.attachments }
        return held.map { file in
            var preview: Data?
            if case .image(let data, _) = file.content { preview = data }
            return DraftAttachment(id: file.id, name: file.name, state: .ready(file), preview: preview)
        }
    }
    private let side: CGFloat = 60

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(tiles) { attachment in
                        if session {
                            ComposerDraftTile(id: attachment.id, face: ComposerTileFace(attachment, moves: moving, canRemove: held == nil),
                                              preview: attachment.preview) { store.removeAttachment(attachment.id) }
                        } else {
                            tile(attachment)
                        }
                    }
                }
                .padding(.horizontal, session ? 14 : 12).padding(.top, 12)
            }
            .scrollIndicators(.hidden)
            ForEach(tiles.filter { $0.ready == nil && $0.state != .preparing }) { attachment in
                Label(note(attachment), systemImage: "exclamationmark.circle")
                    .font(.footnote).padding(.horizontal, 16)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func tile(_ attachment: DraftAttachment) -> some View {
        ZStack(alignment: .topTrailing) {
            thumbnail(attachment)
                .frame(minWidth: side).frame(height: side)
                .clipShape(.rect(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(.white.opacity(0.15), lineWidth: 0.5) }
                .accessibilityElement(children: .ignore)
                // The accessibility audit flags a raw file name such as "notes.md" as not human-readable.
                .accessibilityLabel(Text(verbatim: spokenName(attachment)))
                .accessibilityValue(Text(status(attachment)))
                .accessibilityAddTraits(.isImage)
                .accessibilityIdentifier("attachment")
                .padding(6)
            Button { store.removeAttachment(attachment.id) } label: {
                // The board's small grey badge, ringed in the composer's colour so it sits apart from the thumbnail.
                Image("lucide-x").font(.system(size: 9, weight: .semibold)).foregroundStyle(.white)
                    .frame(width: 20, height: 20)
                    .background(Color(white: 0.333), in: .circle)
                    .overlay { Circle().strokeBorder(Color(white: 0.15), lineWidth: 2) }
                    .frame(width: 44, height: 44, alignment: .topTrailing)
            }
            .buttonStyle(.plain)
            .offset(x: 6, y: -6)
            .accessibilityLabel(Text("Remove \(attachment.name)"))
            .accessibilityIdentifier("remove-attachment")
        }
    }

    @ViewBuilder private func thumbnail(_ attachment: DraftAttachment) -> some View {
        ZStack {
            Rectangle().fill(Color(uiColor: .tertiarySystemFill))
            if let preview = attachment.preview, let image = UIImage(data: preview) {
                Image(uiImage: image).resizable().scaledToFill().frame(width: side, height: side)
            } else if let file = attachment.prepared, file.kind == .text {
                HStack(spacing: 6) {
                    Image(systemName: "doc.text").accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(verbatim: file.name).font(.footnote.weight(.medium)).fixedSize()
                        Text(Int64(file.size), format: .byteCount(style: .file)).font(.caption)
                    }
                    .fixedSize()
                }
                .padding(.horizontal, 12)
            }
            switch attachment.state {
            case .preparing:
                Color.black.opacity(0.45)
                ProgressView().tint(.white)
            case .wontFit, .tooLarge, .unsupported, .failed:
                Color.black.opacity(0.5)
                Image(systemName: "exclamationmark.circle").imageScale(.large).foregroundStyle(.red)
            case .ready:
                EmptyView()
            }
        }
    }

    private func spokenName(_ attachment: DraftAttachment) -> String {
        let base = (attachment.name as NSString).deletingPathExtension
        return base.isEmpty ? attachment.name : base
    }

    private func status(_ attachment: DraftAttachment) -> LocalizedStringKey {
        switch attachment.state {
        case .preparing: "Preparing"
        case .ready(let ready): ready.kind == .text ? "Text file" : "Photo"
        case .wontFit, .tooLarge, .unsupported, .failed: "Won’t be sent"
        }
    }

    private func note(_ attachment: DraftAttachment) -> LocalizedStringKey {
        switch attachment.state {
        case .wontFit: "\(attachment.name) doesn’t fit in this message. A message carries up to 8 MB and 100 photos or files."
        case .tooLarge: "\(attachment.name) is too large to send"
        case .unsupported: "\(attachment.name) can’t be sent. Photos and text files can."
        case .failed: "Couldn’t read \(attachment.name). Remove it to send."
        case .preparing, .ready: ""
        }
    }
}

/// The system camera, for one photo.
struct CameraPicker: UIViewControllerRepresentable {
    let taken: (Data) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.9) { parent.taken(data) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
