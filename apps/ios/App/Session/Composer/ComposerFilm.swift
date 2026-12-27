import AVFoundation
import UIKit
import ZerosCore

/// "Use as pictures": the moments of a video that matter, as pictures, since agents can't watch it. The Mac's
/// "Attach as frames": `VideoMoments` says which ones, and this reads them.
nonisolated enum ComposerFilm {
    struct File: Sendable {
        let name: String
        let mimeType: String
        let data: Data
    }

    /// Up to eight pictures in order, then a text that says when each was taken. Empty when the video can't be read.
    @concurrent static func pictures(of item: ComposerItem, at url: URL) async -> [File] {
        // The file's own name has no ending to go by.
        let asset = AVURLAsset(url: url, options: [AVURLAssetOverrideMIMETypeKey: item.mimeType])
        guard let length = try? await asset.load(.duration).seconds * 1000 else { return [] }
        let samples = await stills(of: asset, at: VideoMoments.sampleTimes(length: length), longest: 32).compactMap {
            still in points(still.picture).map {
                VideoMoments.Sample(time: still.moment, brightness: VideoMoments.brightness(rgba: $0))
            }
        }
        let moments = VideoMoments.pick(length: length, samples: samples)
        let stills = await stills(of: asset, at: moments.map(\.time), longest: 1280)
        guard !stills.isEmpty, !Task.isCancelled else { return [] }
        let files = stills.enumerated().compactMap { index, still in
            UIImage(cgImage: still.picture).jpegData(compressionQuality: 0.85).map {
                File(name: VideoMoments.pictureName(item.name, index: index), mimeType: "image/jpeg", data: $0)
            }
        }
        let timeline = VideoMoments.timeline(item.name, length: length,
                                             pictures: zip(files, moments).map { ($0.name, $1) })
        return files + [File(name: VideoMoments.timelineName(item.name), mimeType: "text/plain",
                             data: Data(timeline.utf8))]
    }

    /// The pictures at these moments. It stops at the first it can't read, and after five seconds, as on the Mac.
    private static func stills(of asset: AVURLAsset, at moments: [Int],
                               longest: CGFloat) async -> [(moment: Int, picture: CGImage)] {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: longest, height: longest)
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let due = ContinuousClock.now + .seconds(5)
        var stills: [(moment: Int, picture: CGImage)] = []
        for moment in moments {
            let time = CMTime(value: Int64(moment), timescale: 1000)
            guard ContinuousClock.now < due, !Task.isCancelled,
                  let still = try? await generator.image(at: time) else { break }
            stills.append((moment, still.image))
        }
        return stills
    }

    /// Red, green, blue and alpha of each point.
    private static func points(_ picture: CGImage) -> [UInt8]? {
        let width = picture.width, height = picture.height
        var points = [UInt8](repeating: 0, count: width * height * 4)
        let isDrawn = points.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return isDrawn ? points : nil
    }
}
