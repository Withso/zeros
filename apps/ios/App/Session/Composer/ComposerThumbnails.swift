import AVFoundation
import ImageIO
import SwiftUI
import ZerosCore

/// Small pictures for the tiles, made from each item's file on this iPhone and kept in memory, and how long its videos
/// and recordings are. Asking for one makes it, one after the other: a large photo takes much memory while it is read.
@Observable final class ComposerThumbnails {
    private struct Made: Sendable {
        var picture: UIImage?
        var seconds: Double?
    }

    private var made: [String: Made] = [:]
    /// What was seen of one before its file is read: the picture that was dragged in.
    private var early: [String: UIImage] = [:]
    @ObservationIgnored private var making: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var newest: Task<Void, Never>?
    @ObservationIgnored private let url: (ComposerItem) -> URL?

    init(url: @escaping (ComposerItem) -> URL?) { self.url = url }

    /// Nil also while it is being made.
    func picture(for item: ComposerItem) -> UIImage? { look(at: item)?.picture ?? early[item.id] }

    func show(_ picture: UIImage, for id: String) { if made[id] == nil { early[id] = picture } }

    /// How long a video or a recording is, in seconds.
    func duration(for item: ComposerItem) -> Double? { look(at: item)?.seconds }

    /// There is one, or it isn't known yet whether there will be.
    func canHavePicture(_ item: ComposerItem) -> Bool {
        guard let made = look(at: item) else { return true }
        return made.picture != nil
    }

    /// Its file is another one now, or it is gone.
    func forget(_ id: String) {
        making.removeValue(forKey: id)?.cancel()
        made[id] = nil
        early[id] = nil
    }

    private func look(at item: ComposerItem) -> Made? {
        if let made = made[item.id] { return made }
        guard item.state != .preparing, making[item.id] == nil else { return nil }
        guard item.file != nil, let url = url(item) else { return Made() }
        let before = newest
        let task = Task {
            await before?.value
            guard !Task.isCancelled else { return }
            let made = await Self.make(item, at: url)
            guard !Task.isCancelled else { return }
            self.made[item.id] = made
            early[item.id] = nil
            making[item.id] = nil
        }
        making[item.id] = task
        newest = task
        return nil
    }

    @concurrent private nonisolated static func make(_ item: ComposerItem, at url: URL) async -> Made {
        if item.kind == .photo { return Made(picture: photo(at: url)) }
        guard item.isVideo || item.mimeType.hasPrefix("audio/") else { return Made() }
        // The file's own name has no ending to go by.
        let asset = AVURLAsset(url: url, options: [AVURLAssetOverrideMIMETypeKey: item.mimeType])
        let seconds = (try? await asset.load(.duration).seconds).flatMap { $0.isFinite ? $0 : nil }
        guard item.kind == .video else { return Made(seconds: seconds) }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: side * 3, height: side * 3)
        let first = try? await generator.image(at: .zero).image
        return Made(picture: first.map { UIImage(cgImage: $0) }, seconds: seconds)
    }

    /// A tile's shorter side: 64 points of three pixels.
    private nonisolated static let side: CGFloat = 192

    /// Read small from the start: a photo of 48 megapixels takes 190 MB when it is read whole.
    private nonisolated static func photo(at url: URL) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? CGFloat,
              let height = properties[kCGImagePropertyPixelHeight] as? CGFloat,
              min(width, height) > 0 else { return nil }
        // The shorter side fills the tile. Of a very long picture less is enough.
        let longest = side * min(4, max(width, height) / min(width, height))
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: longest,
        ] as CFDictionary).map { UIImage(cgImage: $0) }
    }
}
