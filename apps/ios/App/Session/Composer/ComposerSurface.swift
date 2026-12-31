import SwiftUI
import ZerosCore

/// The message field's sizes, in one place: its cards, tiles, buttons and lists have to line up.
enum ComposerSize {
    /// The field at rest: one round line.
    static let closedHeight: CGFloat = 60
    static let closedMargin: CGFloat = 14
    /// The open field and every card above it.
    static let openMargin: CGFloat = 10
    static let openCorner: CGFloat = 28
    static let cardCorner: CGFloat = 24
    static let cardGap: CGFloat = 8
    /// A round button: what you see, and what you can touch.
    static let button: CGFloat = 38
    static let closedButton: CGFloat = 40
    static let touch: CGFloat = 44
    static let tile: CGFloat = 64
    static let tileCorner: CGFloat = 16
    static let tileGap: CGFloat = 8
    /// How many lines the field grows to before its words scroll.
    static let lines = 6
}

extension View {
    /// Apple's glass behind the field and the cards above it.
    func composerCard(corner: CGFloat = ComposerSize.cardCorner) -> some View {
        clipShape(.rect(cornerRadius: corner, style: .continuous))
            .glassEffect(.board, in: .rect(cornerRadius: corner, style: .continuous))
    }
}

extension View {
    /// Around a round button: its touch is wider than what you see, and the row counts what you see. Inside the button it
    /// would cut the touch off.
    func composerTouch(_ side: CGFloat = ComposerSize.button) -> some View { padding((side - ComposerSize.touch) / 2) }
}

extension View {
    /// iOS 26 makes a half-high sheet of glass, and draws no glass on it: a search field and the × would have no ground.
    @ViewBuilder func composerSheetGround() -> some View {
        if #available(iOS 27, *) {
            self
        } else {
            let ground = Color(uiColor: .systemGroupedBackground)
            scrollContentBackground(.hidden).background { ground.ignoresSafeArea() }.presentationBackground(ground)
        }
    }
}

/// A round button of the field: +, the microphone, the arrow that opens it to its whole height.
struct ComposerRoundButton: View {
    let image: String
    let label: LocalizedStringKey
    var side: CGFloat = ComposerSize.button
    var filled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) { ComposerRoundFace(image: image, side: side, filled: filled) }
            .buttonStyle(.plain)
            .composerTouch(side)
            .accessibilityLabel(label)
    }
}

/// What a round button shows, for the ones that are menus. Its size stays when the text grows, as in the drawings.
struct ComposerRoundFace: View {
    let image: String
    var side: CGFloat = ComposerSize.button
    var filled = true

    var body: some View {
        Image(image).font(.system(size: side < 40 ? 16 : 17))
            .foregroundStyle(filled ? ZerosColor.ink : ZerosColor.secondary)
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(filled ? 0.10 : 0), in: .circle)
            .frame(width: ComposerSize.touch, height: ComposerSize.touch)
            .contentShape([.interaction, .accessibility], .circle)
    }
}

struct ComposerInlineGlass: ViewModifier {
    let corner: CGFloat
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        if opaque {
            let shape = RoundedRectangle(cornerRadius: corner, style: .continuous)
            content.clipShape(shape).background(ZerosColor.surface, in: shape)
                .overlay { shape.strokeBorder(Color("border2"), lineWidth: 1).allowsHitTesting(false) }
        } else {
            content.composerCard(corner: corner)
        }
    }
}
