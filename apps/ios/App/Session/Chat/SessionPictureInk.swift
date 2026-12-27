import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Makes small pictures out of large ones with Apple's ImageIO, away from the screen. The large one is never unpacked
/// into a picture of its own.
nonisolated enum SessionPictureInk {
    /// More pixels than this aren't read at all: a small file can hold a picture that fills the phone's memory.
    static let mostPixels = 120_000_000.0

    /// The size as you see it, in pixels, from the file's head alone.
    static func size(of data: Data) -> CGSize? {
        if let size = pngSize(data) { return size }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = (facts[kCGImagePropertyPixelWidth] as? NSNumber)?.doubleValue,
              let height = (facts[kCGImagePropertyPixelHeight] as? NSNumber)?.doubleValue, width > 0, height > 0 else { return nil }
        // From 5 on the camera was held on its side.
        let turned = ((facts[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1) >= 5
        return turned ? CGSize(width: height, height: width) : CGSize(width: width, height: height)
    }

    /// A PNG says its size in its first 24 bytes, so a placeholder has the right shape before anything is read.
    static func pngSize(_ data: Data) -> CGSize? {
        let bytes = [UInt8](data.prefix(24))
        guard bytes.count == 24, bytes.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) else { return nil }
        let number = { (from: Int) in bytes[from..<from + 4].reduce(0) { $0 << 8 | Int($1) } }
        let width = number(16), height = number(20)
        guard width > 0, height > 0, width < 1 << 24, height < 1 << 24 else { return nil }
        return CGSize(width: width, height: height)
    }

    /// The picture, at most `longest` pixels on its long side and ready to draw. Nil for a kind this iPhone can't draw.
    @concurrent static func picture(_ data: Data, longest: Int) async -> UIImage? {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let size = size(of: data), size.width * size.height <= mostPixels,
              let source = CGImageSourceCreateWithData(data as CFData, options),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceShouldCacheImmediately: true,
                  kCGImageSourceThumbnailMaxPixelSize: min(longest, Int(max(size.width, size.height))),
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The picture as a small file: JPEG, or PNG where it is see-through.
    @concurrent static func file(_ image: UIImage) async -> Data? {
        guard let drawing = image.cgImage else { return nil }
        let isClear = switch drawing.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: false
        default: true
        }
        return isClear ? image.pngData() : image.jpegData(compressionQuality: 0.8)
    }
}
