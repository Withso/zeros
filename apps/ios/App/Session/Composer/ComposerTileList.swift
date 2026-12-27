import SwiftUI
import UIKit

/// The row as Apple's collection view: only that lets a tile open a menu when you hold it, and move when you then drag
/// it, with the others making room and the row scrolling along at its edges.
struct ComposerTileList: UIViewRepresentable {
    var tiles: [ComposerTile]
    let actions: ComposerTileActions
    /// You tapped one that isn't allowed; its place in the row.
    let explain: (CGRect) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> ComposerTileRowView {
        let layout = UICollectionViewFlowLayout()
        layout.scrollDirection = .horizontal
        // Between tiles of different widths UIKit takes the second one, which is 10 when nobody sets it.
        layout.minimumLineSpacing = ComposerSize.tileGap
        layout.minimumInteritemSpacing = ComposerSize.tileGap
        let margin = ComposerTileRow.margin
        layout.sectionInset = UIEdgeInsets(top: 0, left: margin, bottom: 0, right: margin)
        let row = ComposerTileRowView(frame: .zero, collectionViewLayout: layout)
        row.backgroundColor = .clear
        row.showsHorizontalScrollIndicator = false
        row.contentInsetAdjustmentBehavior = .never
        row.accessibilityIdentifier = "composer-tiles"
        context.coordinator.fill(row)
        return row
    }

    func updateUIView(_ row: ComposerTileRowView, context: Context) { context.coordinator.show(self, in: row) }

    @MainActor final class Coordinator: NSObject, UICollectionViewDelegateFlowLayout, UICollectionViewDragDelegate,
                                        UICollectionViewDropDelegate {
        private var list: ComposerTileList
        private var shown: [ComposerTile] = []
        private var source: UICollectionViewDiffableDataSource<Int, String>?
        private weak var row: UICollectionView?

        init(_ list: ComposerTileList) { self.list = list }

        func fill(_ row: UICollectionView) {
            let cell = UICollectionView.CellRegistration<ComposerTileCell, String> { [weak self] cell, _, id in
                self?.draw(id, in: cell)
            }
            source = UICollectionViewDiffableDataSource(collectionView: row) { row, path, id in
                row.dequeueConfiguredReusableCell(using: cell, for: path, item: id)
            }
            self.row = row
            row.delegate = self
            row.dragDelegate = self
            row.dropDelegate = self
            row.dragInteractionEnabled = true
        }

        private func draw(_ id: String, in cell: ComposerTileCell) {
            guard let tile = tile(id) else { return }
            cell.face = tile.face
            cell.contentConfiguration = UIHostingConfiguration {
                ComposerTileView(tile: tile, press: { [weak self] in self?.press(id) },
                                 remove: { [weak self] in self?.list.actions.remove(id) },
                                 retry: { [weak self] in self?.list.actions.retry(id) },
                                 usePictures: { [weak self] in self?.list.actions.usePictures(id) })
            }
            .margins(.all, 0)
            .minSize(width: 0, height: 0)
        }

        private func tile(_ id: String) -> ComposerTile? { shown.first { $0.id == id } }

        private func tile(at path: IndexPath) -> ComposerTile? { source?.itemIdentifier(for: path).flatMap(tile) }

        func show(_ list: ComposerTileList, in row: ComposerTileRowView) {
            self.list = list
            guard list.tiles != shown, let source else { return }
            let before = Dictionary(uniqueKeysWithValues: shown.map { ($0.id, $0) })
            shown = list.tiles
            var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
            snapshot.appendSections([0])
            snapshot.appendItems(shown.map(\.id))
            snapshot.reconfigureItems(shown.filter { tile in before[tile.id].map { $0 != tile } ?? false }.map(\.id))
            guard !before.isEmpty else {
                // A draft that comes back starts at its beginning. What is dropped lands at the end.
                row.startsAtEnd = shown.contains(where: \.isFlying)
                return source.apply(snapshot, animatingDifferences: false)
            }
            let moves = !UIAccessibility.isReduceMotionEnabled
            source.apply(snapshot, animatingDifferences: moves)
            if shown.contains(where: { tile in before[tile.id].map { $0.size != tile.size } ?? false }) {
                row.collectionViewLayout.invalidateLayout()
            }
            UIView.animate(withDuration: moves ? 0.25 : 0) { row.layoutIfNeeded() }
            if let added = shown.last(where: { before[$0.id] == nil }), let place = place(added.id, in: row) {
                row.scrollRectToVisible(place.insetBy(dx: -ComposerTileRow.margin, dy: 0), animated: moves)
            }
        }

        private func place(_ id: String, in row: UICollectionView) -> CGRect? {
            source?.indexPath(for: id).flatMap(row.layoutAttributesForItem)?.frame
        }

        func collectionView(_ row: UICollectionView, layout: UICollectionViewLayout,
                            sizeForItemAt path: IndexPath) -> CGSize {
            tile(at: path)?.size ?? CGSize(width: ComposerSize.tile, height: ComposerSize.tile)
        }

        func collectionView(_ row: UICollectionView, didSelectItemAt path: IndexPath) {
            row.deselectItem(at: path, animated: false)
            if let tile = tile(at: path), !tile.isFlying { press(tile.id) }
        }

        private func press(_ id: String) {
            guard let tile = tile(id) else { return }
            if tile.face.canOpen {
                list.actions.open(id)
            } else if tile.face.explains, let row, let place = place(id, in: row) {
                list.explain(place.offsetBy(dx: -row.contentOffset.x, dy: 0))
            }
        }

        func collectionView(_ row: UICollectionView, contextMenuConfigurationForItemsAt paths: [IndexPath],
                            point: CGPoint) -> UIContextMenuConfiguration? {
            guard let tile = paths.first.flatMap(tile(at:)), !tile.isFlying else { return nil }
            let id = tile.id as NSString
            let configuration = UIContextMenuConfiguration(identifier: id, previewProvider: nil) { [weak self] _ in
                self?.menu(tile)
            }
            configuration.preferredMenuElementOrder = .fixed
            return configuration
        }

        private func menu(_ tile: ComposerTile) -> UIMenu {
            let id = tile.id, face = tile.face, actions = list.actions
            func item(_ title: String, _ image: String, isRed: Bool = false,
                      choose: @escaping (String) -> Void) -> UIAction {
                UIAction(title: title, image: UIImage(named: image), attributes: isRed ? .destructive : []) { _ in
                    choose(id)
                }
            }
            var first: [UIMenuElement] = []
            if face.canOpen { first.append(item(String(localized: "Open"), "lucide-eye", choose: actions.open)) }
            if face.canOpen, face.isVideo {
                first.append(item(String(localized: "Use as pictures"), "lucide-film", choose: actions.usePictures))
            }
            if face.canRetry {
                first.append(item(String(localized: "Try again"), "lucide-rotate-ccw", choose: actions.retry))
            }
            let remove = item(String(localized: "Remove"), "lucide-trash-2", isRed: true, choose: actions.remove)
            return UIMenu(children: [UIMenu(options: .displayInline, children: first), remove])
        }

        func collectionView(_ row: UICollectionView, contextMenuConfiguration: UIContextMenuConfiguration,
                            highlightPreviewForItemAt path: IndexPath) -> UITargetedPreview? {
            lifted(contextMenuConfiguration, in: row)
        }

        func collectionView(_ row: UICollectionView, contextMenuConfiguration: UIContextMenuConfiguration,
                            dismissalPreviewForItemAt path: IndexPath) -> UITargetedPreview? {
            lifted(contextMenuConfiguration, in: row)
        }

        /// By its id: once "Remove" took it away, its place in the row is the next one's.
        private func lifted(_ menu: UIContextMenuConfiguration, in row: UICollectionView) -> UITargetedPreview? {
            (menu.identifier as? String).flatMap { source?.indexPath(for: $0) }.flatMap(row.cellForItem).map {
                UITargetedPreview(view: $0, parameters: cut(UIPreviewParameters(), to: $0.bounds))
            }
        }

        /// A lifted tile keeps its round corners, and gets a ground of its own, since the field stays behind.
        private func cut<Parameters: UIPreviewParameters>(_ parameters: Parameters, to bounds: CGRect) -> Parameters {
            parameters.visiblePath = UIBezierPath(roundedRect: bounds, cornerRadius: ComposerSize.tileCorner)
            parameters.backgroundColor = UIColor(ZerosColor.surface)
            return parameters
        }

        func collectionView(_ row: UICollectionView, itemsForBeginning session: any UIDragSession,
                            at path: IndexPath) -> [UIDragItem] {
            guard shown.count > 1, let tile = tile(at: path), !tile.isFlying else { return [] }
            // Without anything in it no other place takes it.
            let item = UIDragItem(itemProvider: NSItemProvider())
            item.localObject = ComposerTileDrag(id: tile.id)
            return [item]
        }

        func collectionView(_ row: UICollectionView,
                            dragPreviewParametersForItemAt path: IndexPath) -> UIDragPreviewParameters? {
            row.cellForItem(at: path).map { cut(UIDragPreviewParameters(), to: $0.bounds) }
        }

        func collectionView(_ row: UICollectionView,
                            dropPreviewParametersForItemAt path: IndexPath) -> UIDragPreviewParameters? {
            row.cellForItem(at: path).map { cut(UIDragPreviewParameters(), to: $0.bounds) }
        }

        func collectionView(_ row: UICollectionView,
                            dragSessionIsRestrictedToDraggingApplication session: any UIDragSession) -> Bool { true }

        /// Anything else goes on to the chat behind the row.
        func collectionView(_ row: UICollectionView, canHandle session: any UIDropSession) -> Bool {
            ComposerTileDrag.isIn(session)
        }

        func collectionView(_ row: UICollectionView, dropSessionDidUpdate session: any UIDropSession,
                            withDestinationIndexPath path: IndexPath?) -> UICollectionViewDropProposal {
            UICollectionViewDropProposal(operation: .move, intent: .insertAtDestinationIndexPath)
        }

        func collectionView(_ row: UICollectionView, performDropWith coordinator: any UICollectionViewDropCoordinator) {
            guard let row = row as? ComposerTileRowView, let item = coordinator.items.first?.dragItem,
                  let id = (item.localObject as? ComposerTileDrag)?.id,
                  let from = shown.firstIndex(where: { $0.id == id }) else { return }
            let to = min(coordinator.destinationIndexPath?.item ?? shown.count, shown.count - 1)
            var moved = list
            moved.tiles.insert(moved.tiles.remove(at: from), at: to)
            show(moved, in: row)
            coordinator.drop(item, toItemAt: IndexPath(item: to, section: 0))
            if to != from { list.actions.move(id, to) }
        }
    }
}

/// A SwiftUI button also answers a touch some points beside it, which over a small picture is nearly everywhere. So the
/// cell says itself what is for the buttons, and keeps every other touch for opening, holding and dragging.
final class ComposerTileCell: UICollectionViewCell {
    var face: ComposerTileFace?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event), let face else { return nil }
        return ComposerTileView.buttons(face, in: bounds).contains(point) ? hit : self
    }
}

/// Fades at its right edge while there is more behind it.
final class ComposerTileRowView: UICollectionView {
    /// Shows its last tile first. It can only once it has a size.
    var startsAtEnd = false
    private let fade = CAGradientLayer()

    override init(frame: CGRect, collectionViewLayout layout: UICollectionViewLayout) {
        super.init(frame: frame, collectionViewLayout: layout)
        fade.startPoint = CGPoint(x: 0, y: 0.5)
        fade.endPoint = CGPoint(x: 1, y: 0.5)
        fade.locations = [0, 0.86, 1]
        layer.mask = fade
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        if startsAtEnd, bounds.width > 0 {
            startsAtEnd = false
            contentOffset.x = max(0, contentSize.width - bounds.width)
        }
        // Gone by the time the last tile stands free.
        let hidden = contentSize.width - ComposerTileRow.margin - bounds.maxX
        let edge = 1 - min(1, max(0, hidden / 24))
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fade.frame = bounds
        fade.colors = [1, 1, edge].map { CGColor(gray: 0, alpha: $0) }
        CATransaction.commit()
    }
}
