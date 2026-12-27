#if DEBUG
import AVFoundation
import SwiftUI
import UIKit
import ZerosCore

/// The tiles with the drawings' content, in a field without its buttons. What you do with them works as in the chat.
/// `tiles-add` starts empty, and "Add" lets one more fly in.
struct ComposerTilesLab: View {
    let name: String
    @State private var sample: ComposerTilesSample?

    var body: some View {
        ComposerLabPage {
            if let sample { ComposerTilesLabField(sample: sample, adds: name == "tiles-add") }
        }
        .task {
            // It runs again when Apple's viewer closes.
            guard sample == nil else { return }
            let sample = ComposerTilesSample()
            await sample.fill(Int(name.drop { $0 != "-" }.dropFirst()) ?? 0)
            self.sample = sample
        }
    }
}

private struct ComposerTilesLabField: View {
    @Bindable var sample: ComposerTilesSample
    let adds: Bool
    @State private var words = CGRect.zero

    var body: some View {
        VStack(alignment: .leading, spacing: ComposerTiles.gap) {
            if !sample.items.isEmpty { tiles }
            Text(verbatim: sample.words.isEmpty ? "Send follow up" : sample.words)
                .foregroundStyle(sample.words.isEmpty ? ZerosColor.quiet : ZerosColor.ink)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { words = $0 }
        }
        .padding(.vertical, 12)
        .composerCard(corner: ComposerSize.openCorner)
        .padding(.horizontal, ComposerSize.openMargin).padding(.bottom, 12)
        .overlay(alignment: .topTrailing) {
            if adds { Button("Add", action: add).offset(x: -20, y: -40).accessibilityIdentifier("tiles-add") }
        }
        .overlay(alignment: .bottom) {
            Color.clear.frame(width: 1, height: 1)
                .accessibilityElement()
                .accessibilityLabel(Text(verbatim: sample.events.joined(separator: "\n")))
                .accessibilityIdentifier("tiles-events")
        }
        .composerViewer($sample.open, items: sample.items, url: sample.url, drawn: sample.draw)
    }

    private var tiles: ComposerTiles {
        ComposerTiles(items: sample.items, waits: sample.waits, thumbnails: sample.thumbnails, flying: sample.flying,
                      actions: sample.actions)
    }

    /// As a drop does: its place is asked for in the same moment, before the row knows of it.
    private func add() {
        let id = sample.fly()
        guard let place = tiles.place(of: id, above: words) else { return }
        sample.say("place \(place.minX) \(place.minY) \(place.width) \(place.height)")
    }
}

/// What stands in one drawing, with real files behind it.
@Observable final class ComposerTilesSample {
    private(set) var items: [ComposerItem] = []
    private(set) var waits: [String: AttachmentUpdate.Wait] = [:]
    private(set) var flying: Set<String> = []
    private(set) var words = ""
    private(set) var events = ["lab"]
    var open: String?
    @ObservationIgnored private let folder: URL
    let thumbnails: ComposerThumbnails

    init() {
        let folder = FileManager.default.temporaryDirectory.appending(path: "composer-tiles-lab")
        self.folder = folder
        thumbnails = ComposerThumbnails { folder.appending(path: $0.id) }
        try? FileManager.default.removeItem(at: folder)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    func url(_ item: ComposerItem) -> URL? { folder.appending(path: item.id) }

    func say(_ event: String) { events.append(event) }

    var actions: ComposerTileActions {
        ComposerTileActions(
            open: { [self] in
                say("open \($0)")
                open = $0
            },
            remove: { [self] id in
                say("remove \(id)")
                items.removeAll { $0.id == id }
                thumbnails.forget(id)
            },
            retry: { [self] id in
                say("retry \(id)")
                change(id) { $0.state = .uploading(sent: $0.size / 4) }
            },
            move: { [self] id, index in
                say("move \(id) \(index)")
                guard let from = items.firstIndex(where: { $0.id == id }) else { return }
                items.insert(items.remove(at: from), at: index)
            },
            usePictures: { [self] id in
                say("pictures \(id)")
                Task { await takePictures(of: id) }
            })
    }

    /// As on the Mac: the video stays, and its pictures come right behind it.
    private func takePictures(of id: String) async {
        guard let index = items.firstIndex(where: { $0.id == id }), let url = url(items[index]) else { return }
        let video = items[index]
        let files = await ComposerFilm.pictures(of: video, at: url)
        say("made \(files.map(\.name).joined(separator: " "))")
        let group = CloudPromptSegmentGroupName(id: "group-\(id)", name: VideoMoments.groupName(video.name))
        items.insert(contentsOf: files.map { file in
            let id = file.name.replacing(".", with: "-")
            try? file.data.write(to: folder.appending(path: id))
            return ComposerItem(id: id, kind: file.mimeType == "image/jpeg" ? .photo : .file, name: file.name,
                                detail: "1 KB", mimeType: file.mimeType, size: file.data.count, file: id, group: group,
                                state: Self.there)
        }, at: index + 1)
    }

    func draw(_ id: String, _ file: URL) {
        say("drawn \(id) \(file.pathExtension)")
        _ = try? FileManager.default.replaceItemAt(folder.appending(path: id), withItemAt: file)
        thumbnails.forget(id)
    }

    /// One more photo, in the air for a moment.
    func fly() -> String {
        let id = "new\(items.count)"
        items.append(photo(items.count % 10, id: id, .preparing))
        flying.insert(id)
        Task {
            try? await Task.sleep(for: .milliseconds(500))
            flying.remove(id)
            change(id) { $0.state = .uploading(sent: 640_000) }
        }
        return id
    }

    private func change(_ id: String, _ change: (inout ComposerItem) -> Void) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[index])
    }

    private static let there = ComposerItem.State.uploaded(path: "", absolutePath: "")

    /// With what the drawing of this number holds.
    func fill(_ number: Int) async {
        let layout = "match this layout, and keep our colours", spec = "does the app follow this spec?"
        switch number {
        case 10: (words, items) = (layout, [shot(.uploading(sent: 640_000)), photo(1)])
        case 34: (words, items) = (layout, [shot()])
        case 35: (words, items) = (spec, [shot(), photo(1), pdf()])
        case 36: (words, items) = ("these are all the places I found", [shot()] + [1, 7, 3, 5, 2].map { photo($0) })
        case 37: items = await everyKind()
        case 38: (words, items) = ("the row jumps at the end of this", [await video(.video), spacing])
        case 39: (words, items) = ("does the app follow", [shot(), photo(1, .uploading(sent: 640_000)),
                                                           pdf(.uploading(sent: 882_000)), photo(3, .waiting)])
        case 40: (words, items) = ("compare this with the iPhone",
                                   [file("Loader on the Mac.mov", "312 MB", "video/quicktime", size: 312_000_000,
                                         .uploading(sent: 96_000_000), text: "")])
        case 41: items = [shot(), photo(1), photo(3)]
        case 42: (words, items) = (layout, [shot(), photo(3)])
        case 43: items = [shot()]
        case 44: (words, items) = ("here is how it looks on my phone", [recording, shot()])
        case 45: (words, items) = ("here are the old icons",
                                   [gone("old-assets.zip", "application/zip", .notAllowed), shot()])
        case 46: (words, items) = (spec, [shot(.failed), pdf()])
        case 47: (words, items) = (spec, [gone("Motion spec.pdf", "application/pdf", .notFound), shot()])
        case 48, 49:
            (words, items) = (spec, [shot(.waiting), pdf(.waiting)])
            waits = ["shot": number == 48 ? .connection : .workspace, "pdf": number == 48 ? .connection : .workspace]
        case 50: items = [photo(7), photo(1), shot(), photo(3), photo(5), photo(2)]
        case 51: items = [recording]
        default: break
        }
    }

    private func everyKind() async -> [ComposerItem] {
        let paste = (1...214).map { "\($0): the row’s height is 64, größer never" }.joined(separator: "\n")
        return [
            pdf(),
            spacing,
            file("Timings.xlsx", "38 KB", "application/vnd.ms-excel", text: ""),
            await video(.file),
            file("Rows.fig", "6 MB", "application/octet-stream", text: ""),
            file("rows.json", "12 KB", "application/json", text: "{\"rows\": 12}"),
            file("pasted-1.txt", "214 lines", "text/plain", kind: .pastedText, text: paste),
            file("Bottom bar", "Chat", "text/markdown", kind: .chat, text: "How high is the bottom bar?"),
            file("“I would switch them too”", "Quote", "text/plain", kind: .quote, text: "I would switch them too"),
            file("Maya: use the token here", "Line 42", "text/markdown", kind: .comment, text: "use the token here"),
        ]
    }

    private var spacing: ComposerItem { file("spacing.md", "4 KB", "text/markdown", text: "# Spacing") }

    private var recording: ComposerItem { gone("Screen recording.mov", "video/quicktime", .tooLarge) }

    private func gone(_ name: String, _ type: String, _ state: ComposerItem.State) -> ComposerItem {
        ComposerItem(id: "gone", kind: .file, name: name, detail: "", mimeType: type, size: 0, state: state)
    }

    private func file(_ name: String, _ detail: String, _ type: String, kind: ComposerItem.Kind = .file,
                      size: Int = 1000, _ state: ComposerItem.State = there, text: String) -> ComposerItem {
        let id = name.filter { $0.isASCII && $0.isLetter }
        try? Data(text.utf8).write(to: folder.appending(path: id))
        return ComposerItem(id: id, kind: kind, name: name, detail: detail, mimeType: type, size: size, file: id,
                            state: state)
    }

    private func pdf(_ state: ComposerItem.State = there) -> ComposerItem {
        let page = CGRect(x: 0, y: 0, width: 595, height: 842)
        let data = UIGraphicsPDFRenderer(bounds: page).pdfData { context in
            context.beginPage()
            ("Motion spec" as NSString).draw(at: CGPoint(x: 60, y: 60),
                                             withAttributes: [.font: UIFont.boldSystemFont(ofSize: 32)])
        }
        try? data.write(to: folder.appending(path: "pdf"))
        return ComposerItem(id: "pdf", kind: .file, name: "Motion spec.pdf", detail: "2.1 MB",
                            mimeType: "application/pdf", size: 2_100_000, file: "pdf", state: state)
    }

    private func shot(_ state: ComposerItem.State = there) -> ComposerItem { photo(0, id: "shot", state) }

    private func photo(_ number: Int, id: String? = nil, _ state: ComposerItem.State = there) -> ComposerItem {
        let id = id ?? "photo\(number)"
        try? ComposerTilesPicture.png(number).write(to: folder.appending(path: id))
        return ComposerItem(id: id, kind: .photo, name: number == 0 ? "Screenshot" : "Photo \(number)", detail: "1 MB",
                            mimeType: "image/png", size: 1_000_000, file: id, state: state)
    }

    private func video(_ kind: ComposerItem.Kind) async -> ComposerItem {
        try? await ComposerTilesPicture.video(to: folder.appending(path: "video"))
        return ComposerItem(id: "video", kind: kind, name: "Loader.mov", detail: "18 MB", mimeType: "video/quicktime",
                            size: 18_000_000, file: "video", state: Self.there)
    }
}

/// The drawings' small made-up pictures: a page, a landscape, a plan, code, bars and a list.
nonisolated enum ComposerTilesPicture {
    static func png(_ number: Int) -> Data {
        // The first is as tall as a screenshot.
        let size = CGSize(width: 600, height: number == 0 ? 1300 : 600)
        return UIGraphicsImageRenderer(size: size).pngData { draw(number, on: $0.cgContext, size) }
    }

    /// 14 seconds, one picture each: three scenes.
    @concurrent static func video(to url: URL) async throws {
        let size = CGSize(width: 480, height: 320), file = url.appendingPathExtension("mov")
        let writer = try AVAssetWriter(outputURL: file, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: size.width, AVVideoHeightKey: size.height,
        ])
        let pictures = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input)
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        for second in 0..<14 {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(10)) }
            var buffer: CVPixelBuffer?
            CVPixelBufferCreate(nil, Int(size.width), Int(size.height), kCVPixelFormatType_32BGRA, nil, &buffer)
            guard let buffer else { throw CocoaError(.fileWriteUnknown) }
            CVPixelBufferLockBaseAddress(buffer, [])
            let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: Int(size.width),
                                    height: Int(size.height), bitsPerComponent: 8,
                                    bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                    space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue
                                        | CGBitmapInfo.byteOrder32Little.rawValue)
            if let context { draw(second < 5 ? 4 : second < 10 ? 2 : 1, on: context, size) }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            pictures.append(buffer, withPresentationTime: CMTime(value: Int64(second), timescale: 1))
        }
        input.markAsFinished()
        writer.endSession(atSourceTime: CMTime(value: 14, timescale: 1))
        await writer.finishWriting()
        try FileManager.default.moveItem(at: file, to: url)
    }

    private static func draw(_ number: Int, on context: CGContext, _ size: CGSize) {
        /// In hundredths of the picture.
        func block(_ x: Double, _ y: Double, _ width: Double, _ height: Double, _ color: Int) {
            func part(_ shift: Int) -> CGFloat { CGFloat(color >> shift & 0xff) / 255 }
            context.setFillColor(CGColor(red: part(16), green: part(8), blue: part(0), alpha: 1))
            context.fill(CGRect(x: x * size.width / 100, y: y * size.height / 100, width: width * size.width / 100,
                                height: height * size.height / 100))
        }
        let widths: [Double] = [62, 48, 56, 40, 58, 44, 50, 30]
        switch number {
        case 1:
            block(0, 0, 100, 100, 0xf4f4f2)
            block(10, 22, 52, 7, 0x30302e)
            for line in 0..<5 { block(10, 36 + Double(line) * 8, widths[line] + 14, 3.4, 0xb9b9b4) }
        case 2:
            for band in 0..<10 { block(0, Double(band) * 10, 100, 10, 0xf0b27a - band * 0x0a0106) }
            block(0, 70, 100, 30, 0x2b3e4d)
        case 3:
            block(0, 0, 100, 100, 0xe9ebee)
            block(12, 18, 34, 26, 0x4a6fb0)
            block(56, 18, 32, 26, 0xb0564a)
            for line in 0..<3 { block(14, 58 + Double(line) * 10, widths[line] + 6, 3, 0x8b9099) }
        case 5:
            block(0, 0, 100, 100, 0x20242a)
            for bar in 0..<6 {
                block(10 + Double(bar) * 14, 86 - widths[bar], 9, widths[bar], bar == 5 ? 0x6cc581 : 0x5d6b7c)
            }
        case 7:
            block(0, 0, 100, 100, 0xf2f2f7)
            block(8, 10, 44, 7, 0x1c1c1e)
            for row in 0..<3 { block(6, 26 + Double(row) * 26, 88, 19, 0xffffff) }
        default:
            block(0, 0, 100, 100, 0x17181c)
            for line in 0..<8 { block(8 + Double(line % 3) * 6, 12 + Double(line) * 10, widths[line], 3.6, 0x6fa7ee) }
        }
    }
}
#endif
