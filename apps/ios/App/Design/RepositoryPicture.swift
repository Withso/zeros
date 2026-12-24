import UIKit

/// A picture for a repository's tile, small enough to keep and to send around: at most 120 pixels a side, which the
/// largest tile (36 points) needs at three pixels a point.
nonisolated struct RepositoryPicture: Codable, Equatable, Sendable {
    let data: Data
    let image: UIImage

    private static let side: CGFloat = 120

    /// Nil for anything the phone can't draw.
    init?(_ source: Data) {
        guard let whole = UIImage(data: source) else { return nil }
        let pixels = CGSize(width: whole.size.width * whole.scale, height: whole.size.height * whole.scale)
        let most = max(pixels.width, pixels.height)
        guard most > 0 else { return nil }
        if most <= Self.side {
            guard let ready = whole.preparingForDisplay() else { return nil }
            (data, image) = (source, ready)
        } else {
            let part = Self.side / most
            guard let small = whole.preparingThumbnail(of: CGSize(width: max(1, pixels.width * part),
                                                                  height: max(1, pixels.height * part))),
                  let png = small.pngData() else { return nil }
            (data, image) = (png, small)
        }
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        guard let picture = RepositoryPicture(try container.decode(Data.self)) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a picture")
        }
        self = picture
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(data)
    }

    static func == (one: Self, other: Self) -> Bool { one.data == other.data }
}
