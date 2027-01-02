import SwiftUI
import UIKit

/// One tile as it is drawn now.
struct ComposerTile: Equatable, Identifiable {
    let id: String
    let face: ComposerTileFace
    let picture: UIImage?
    /// Still in the air: its place is kept, and nothing is shown.
    let isFlying: Bool
    let size: CGSize
}

/// The tiles' sizes at one text size. They are worked out, not measured on the screen, so a tile's place is known
/// before it is drawn.
struct ComposerTileSize {
    let height: CGFloat
    private let name: UIFont
    private let words: UIFont
    private let widest: CGFloat

    init(_ textSize: UIContentSizeCategory = UIApplication.shared.preferredContentSizeCategory) {
        let traits = UITraitCollection(preferredContentSizeCategory: textSize)
        func points(_ style: UIFont.TextStyle) -> CGFloat {
            UIFont.preferredFont(forTextStyle: style, compatibleWith: traits).pointSize
        }
        let weight: UIFont.Weight = UIAccessibility.isBoldTextEnabled ? .semibold : .regular
        name = .systemFont(ofSize: points(.subheadline), weight: weight)
        words = .monospacedDigitSystemFont(ofSize: points(.footnote), weight: weight)
        // The biggest letters need more than the drawn 64.
        height = max(ComposerSize.tile, (name.lineHeight + words.lineHeight).rounded(.up) + 16)
        widest = textSize.isAccessibilityCategory ? 330 : 312
    }

    func callAsFunction(_ face: ComposerTileFace) -> CGSize {
        guard !face.isPicture else { return CGSize(width: face.isVideo ? height * 1.5 : height, height: height) }
        let text = max(width(face.name, name), width(face.words, words)).rounded(.up) + 1
        let around = ComposerWideTile.leading + ComposerWideTile.side(face.lead) + ComposerWideTile.gap
            + ComposerWideTile.trailing(face)
        return CGSize(width: min(widest, around + text), height: height)
    }

    private func width(_ text: String, _ font: UIFont) -> CGFloat {
        (text as NSString).size(withAttributes: [.font: font]).width
    }
}

/// A tile: what you brought, and its ×.
struct ComposerTileView: View {
    let tile: ComposerTile
    /// Opens it, or says why it can't be sent.
    let press: () -> Void
    let remove: () -> Void
    let retry: () -> Void
    let usePictures: () -> Void

    /// Where a touch is for the ×, or for the arrow before it. Everywhere else it is for the tile.
    static func buttons(_ face: ComposerTileFace, in tile: CGRect) -> CGRect {
        let side = ComposerTileRemove.side(face)
        let width = face.canRetry && !face.isPicture ? side + ComposerSize.touch : side
        return CGRect(x: tile.maxX - width, y: face.isPicture ? tile.minY : tile.midY - side / 2,
                      width: width, height: side)
    }

    var body: some View {
        Group {
            if tile.face.isPicture {
                ComposerPictureTile(face: tile.face, picture: tile.picture)
                    .modifier(ComposerTileVoice(face: tile.face, press: press, usePictures: usePictures))
                    .overlay(alignment: .topTrailing) {
                        if tile.face.canRemove { ComposerTileRemove(face: tile.face, action: remove) }
                    }
            } else {
                ComposerWideTile(face: tile.face, picture: tile.picture)
                    .modifier(ComposerTileVoice(face: tile.face, press: press, usePictures: usePictures))
                    .overlay(alignment: .trailing) {
                        HStack(spacing: 0) {
                            if tile.face.canRetry { ComposerTileRetry(action: retry) }
                            if tile.face.canRemove { ComposerTileRemove(face: tile.face, action: remove) }
                        }
                    }
            }
        }
        .frame(width: tile.size.width, height: tile.size.height)
        .opacity(tile.isFlying ? 0 : 1)
        .accessibilityHidden(tile.isFlying)
    }
}

/// A tile of a session or a chat that isn't made yet. Nothing opens there.
struct ComposerDraftTile: View {
    let id: String
    let face: ComposerTileFace
    var preview: Data?
    var remove: () -> Void = {}
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        ComposerTileView(tile: ComposerTile(id: id, face: face, picture: preview.flatMap { UIImage(data: $0) }, isFlying: false,
                                            size: ComposerTileSize(UIContentSizeCategory(textSize))(face)),
                         press: {}, remove: remove, retry: {}, usePictures: {})
    }
}

/// A tile is one thing for VoiceOver, with its buttons beside it.
private struct ComposerTileVoice: ViewModifier {
    let face: ComposerTileFace
    let press: () -> Void
    let usePictures: () -> Void

    func body(content: Content) -> some View {
        content
            .accessibilityElement(children: .ignore)
            // A tall picture reaches past its tile, and only the tile counts.
            .contentShape(.accessibility, .rect)
            .accessibilityLabel(Text(verbatim: face.spokenName))
            .accessibilityValue(Text(verbatim: face.spokenWords))
            .accessibilityAddTraits(face.canOpen || face.explains ? .isButton : [])
            .accessibilityAction(.default, press)
            .accessibilityActions {
                if face.isVideo && face.canOpen { Button("Use as pictures", action: usePictures) }
            }
            .accessibilityIdentifier("composer-tile")
    }
}

/// A photo or a video, with how far it is over it.
private struct ComposerPictureTile: View {
    let face: ComposerTileFace
    let picture: UIImage?

    var body: some View {
        ComposerTilePicture(picture: picture, corner: ComposerSize.tileCorner)
            .overlay { cover.clipShape(.rect(cornerRadius: ComposerSize.tileCorner)) }
            .overlay(alignment: .bottomLeading) { length }
    }

    @ViewBuilder private var cover: some View {
        switch face.status {
        case .preparing: veil(0.62) { ComposerTileLoader(side: 16, isWhite: true) }
        case .turn, .preparingStill: veil(0.5) { Image("lucide-clock").font(.system(size: 17, weight: .semibold)) }
        case .sending(let words, _):
            veil(0.62) { Text(verbatim: words).boardFont(14, weight: .semibold).monospacedDigit() }
        case .ready, .waits, .wrong: EmptyView()
        }
    }

    private func veil(_ opacity: Double, @ViewBuilder _ content: () -> some View) -> some View {
        ZStack {
            Color(white: 0.078, opacity: opacity)
            content().foregroundStyle(.white)
        }
    }

    @ViewBuilder private var length: some View {
        if let length = face.length {
            HStack(spacing: 4) {
                Image(systemName: "play.fill").font(.system(size: 8))
                Text(verbatim: length).boardFont(11, weight: .semibold, relativeTo: .caption2).monospacedDigit()
            }
            .foregroundStyle(.white)
            .shadow(color: .black, radius: 1, y: 1)
            .padding(.leading, 6).padding(.bottom, 5)
        }
    }
}

/// The middle of a picture, with a thin light edge, so a dark one ends somewhere.
private struct ComposerTilePicture: View {
    let picture: UIImage?
    let corner: CGFloat

    var body: some View {
        Color.white.opacity(0.07)
            .overlay {
                if let picture {
                    Image(uiImage: picture).resizable().scaledToFill().accessibilityHidden(true)
                }
            }
            .clipShape(.rect(cornerRadius: corner))
            .overlay { RoundedRectangle(cornerRadius: corner).strokeBorder(.white.opacity(0.18), lineWidth: 0.5) }
    }
}

/// A file, or a picture that has something to say: what it is, its name, and one or two words.
private struct ComposerWideTile: View {
    static let leading: CGFloat = 12
    static let gap: CGFloat = 10
    let face: ComposerTileFace
    let picture: UIImage?

    static func side(_ lead: ComposerTileFace.Lead) -> CGFloat { lead == .picture ? 44 : 40 }

    /// Room for the ×, and for the arrow before it.
    static func trailing(_ face: ComposerTileFace) -> CGFloat { face.canRetry ? 74 : face.canRemove ? 42 : leading }

    var body: some View {
        HStack(spacing: Self.gap) {
            lead.frame(width: Self.side(face.lead), height: Self.side(face.lead))
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: face.name).font(.subheadline).foregroundStyle(ZerosColor.ink).boardLine()
                words.boardLine(.footnote)
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, Self.leading).padding(.trailing, Self.trailing(face))
        .frame(maxHeight: .infinity)
        .background(.white.opacity(0.07))
        .overlay(alignment: .bottomLeading) { line }
        .clipShape(.rect(cornerRadius: ComposerSize.tileCorner))
        .overlay {
            RoundedRectangle(cornerRadius: ComposerSize.tileCorner).strokeBorder(.white.opacity(0.12), lineWidth: 0.5)
        }
    }

    @ViewBuilder private var lead: some View {
        switch face.lead {
        case .picture: ComposerTilePicture(picture: picture, corner: 11)
        case .kind(let kind):
            Text(verbatim: kind.letters)
                .font(.system(size: kind.letters.count > 2 ? 12 : kind.letters.count > 1 ? 14 : 18, weight: .bold))
                .foregroundStyle(Color(kind.color))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(kind.color).opacity(0.15), in: .rect(cornerRadius: 11))
        case .symbol(let image):
            Image(image).font(.system(size: 17)).foregroundStyle(ZerosColor.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.white.opacity(0.08), in: .rect(cornerRadius: 11))
        }
    }

    @ViewBuilder private var words: some View {
        switch face.status {
        case .preparing: ComposerTileLoader(side: 12)
        case .turn, .preparingStill: Image("lucide-clock").font(.footnote).foregroundStyle(ZerosColor.quiet)
        case .wrong(let words): Text(verbatim: words).font(.footnote).foregroundStyle(Color("red-text"))
        case .ready, .sending, .waits:
            Text(verbatim: face.words).font(.footnote).monospacedDigit().foregroundStyle(ZerosColor.quiet)
        }
    }

    /// Fills from the left while it goes up.
    @ViewBuilder private var line: some View {
        if case .sending(_, let share) = face.status {
            GeometryReader { space in
                ZerosColor.ink.frame(width: space.size.width * share)
            }
            .frame(height: 2.5)
        }
    }
}

/// The Run stream, moving from when it came.
private struct ComposerTileLoader: View {
    let side: CGFloat
    var isWhite = false
    @State private var since = Date()

    var body: some View {
        let stream = RunStream(phase: 0, since: since, side: side)
        if isWhite { Color.white.frame(width: side, height: side).mask { stream } } else { stream }
    }
}

// Both buttons show 22 and take a touch of 44, inside their own tile: a tap beside one never reaches the next tile's.

private struct ComposerTileRemove: View {
    let face: ComposerTileFace
    let action: () -> Void

    /// 44 would reach past the middle of a picture, and a tap there has to open it.
    static func side(_ face: ComposerTileFace) -> CGFloat { face.isPicture && face.canOpen ? 30 : ComposerSize.touch }

    var body: some View {
        Button(action: action) {
            Image("lucide-x").font(.system(size: 11, weight: .bold))
                .foregroundStyle(face.isPicture ? .white : ZerosColor.secondary)
                .frame(width: 22, height: 22)
                .background(face.isPicture ? Color(white: 0.078, opacity: 0.78) : .white.opacity(0.10), in: .circle)
                .padding(face.isPicture ? 5 : 10)
                .frame(width: Self.side(face), height: Self.side(face),
                       alignment: face.isPicture ? .topTrailing : .trailing)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Remove \(face.spokenName)"))
        .accessibilityIdentifier("composer-tile-remove")
    }
}

private struct ComposerTileRetry: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image("lucide-rotate-ccw").font(.system(size: 16, weight: .semibold)).foregroundStyle(ZerosColor.ink)
                .frame(width: 22, height: 22)
                // As near to the × as it is drawn: 10 points.
                .offset(x: 2)
                .frame(width: ComposerSize.touch, height: ComposerSize.touch, alignment: .trailing)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Try again")
        .accessibilityIdentifier("composer-tile-again")
    }
}
