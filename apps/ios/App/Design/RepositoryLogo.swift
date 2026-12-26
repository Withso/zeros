import SwiftUI

/// A repository's icon on its grey tile, or its initial where it has none, as on the Mac: 20pt beside its heading, 18pt
/// at a row's end, 16pt in the New workspace chip, 36pt atop a new session. The letter and corners keep the board's
/// proportions at every size, and an icon the Mac's.
struct RepositoryLogo: View {
    let repository: String
    @Environment(RepositoryIcons.self) private var icons: RepositoryIcons?
    @ScaledMetric private var side: Double

    init(repository: String, side: Double = 20) {
        self.repository = repository
        // From 20 points up with the names beside it, so a heading's name stays above its rows' names at every text size.
        _side = ScaledMetric(wrappedValue: side, relativeTo: side > 28 ? .title3 : side < 20 ? .caption : .body)
    }

    var body: some View {
        let icon = icons?.icon(of: repository), tile = RoundedRectangle(cornerRadius: side * 0.28, style: .circular)
        content(icon)
            .frame(width: side, height: side)
            .background(Color("bg4"), in: tile)
            .clipShape(tile)
            // A dark picture keeps an edge on the dark list; on a light one it can't be seen.
            .overlay { if case .picture = icon { tile.strokeBorder(.white.opacity(0.2)) } }
            .accessibilityHidden(true)
            .task(id: repository) { await icons?.look(for: repository) }
    }

    @ViewBuilder private func content(_ icon: RepositoryIcons.Icon?) -> some View {
        switch icon {
        case .picture(let picture):
            Image(uiImage: picture.image).resizable().interpolation(.high).scaledToFill()
        case .symbol(let name):
            Image(name).font(.system(size: side * 0.83)).foregroundStyle(ZerosColor.secondary)
        case .emoji(let emoji):
            drawn(emoji, size: 0.7)
        case nil:
            drawn(repository.repositoryName.first.map { String($0).lowercased() } ?? "·", size: 0.55, weight: .bold)
        }
    }

    /// Drawn, not set as text: a letter this small is a picture, which the accessibility audit would read as text.
    private func drawn(_ text: String, size: Double, weight: Font.Weight = .regular) -> some View {
        Canvas { context, tile in
            context.draw(Text(verbatim: text).font(.system(size: tile.width * size, weight: weight))
                .foregroundStyle(ZerosColor.secondary), at: CGPoint(x: tile.width / 2, y: tile.height / 2))
        }
    }
}
