import SwiftUI
import ZerosCore

/// What you do with a tile, by its item's id.
struct ComposerTileActions {
    let open: (String) -> Void
    let remove: (String) -> Void
    let retry: (String) -> Void
    /// Where it stands from now on.
    let move: (_ id: String, _ index: Int) -> Void
    let usePictures: (String) -> Void
}

/// What you bring with a message, in one row above your words. The row never gets higher: it scrolls sideways.
struct ComposerTiles: View {
    /// Between the row and the words under it.
    static let gap: CGFloat = 12

    let items: [ComposerItem]
    /// What a waiting one waits for, when it isn't only its turn.
    let waits: [String: AttachmentUpdate.Wait]
    let thumbnails: ComposerThumbnails
    /// Dropped and still in the air: they keep their place and show nothing.
    let flying: Set<String>
    let actions: ComposerTileActions

    @State private var explains = false
    @State private var explained = CGRect.zero
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        let size = ComposerTileSize(UIContentSizeCategory(textSize))
        ComposerTileList(tiles: tiles(size), actions: actions) { place in
            explained = place
            explains = true
        }
        .frame(height: size.height)
        .popover(isPresented: $explains, attachmentAnchor: .rect(.rect(explained)), arrowEdge: .bottom) {
            Text("Archives, installers and programs can’t be sent.")
                .font(.subheadline).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(width: 218, alignment: .leading)
                .padding(.horizontal, 16).padding(.vertical, 12)
                .presentationCompactAdaptation(.popover)
        }
    }

    /// Where an item's tile stands in the window once the row has come to its end, also when it was added this moment
    /// and isn't drawn yet. Nil for one that is out of sight then. `words`: the place of the text under the row, as
    /// wide as the field. It stays where it is when the first tile comes, since the field grows upwards.
    func place(of id: String, above words: CGRect) -> CGRect? {
        let tiles = tiles(ComposerTileSize())
        let widths = tiles.map(\.size.width)
        guard let index = tiles.firstIndex(where: { $0.id == id }),
              let left = ComposerTileRow.left(of: index, widths: widths, in: words.width) else { return nil }
        let size = tiles[index].size
        return CGRect(origin: CGPoint(x: words.minX + left, y: words.minY - Self.gap - size.height), size: size)
    }

    private func tiles(_ size: ComposerTileSize) -> [ComposerTile] {
        items.map { item in
            let face = ComposerTileFace(item, waitsFor: waits[item.id], hasPicture: thumbnails.canHavePicture(item),
                                        seconds: thumbnails.duration(for: item))
            return ComposerTile(id: item.id, face: face, picture: thumbnails.picture(for: item),
                                isFlying: flying.contains(item.id), size: size(face))
        }
    }
}
