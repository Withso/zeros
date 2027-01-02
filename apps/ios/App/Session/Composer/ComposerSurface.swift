import SwiftUI
import ZerosCore

/// The message field's sizes, in one place: its cards, tiles, buttons and lists have to line up.
enum ComposerSize {
    static let fieldHeight: CGFloat = 48
    static let fieldMargin: CGFloat = 16
    static let fieldBottom: CGFloat = 24
    static let homeBarGap: CGFloat = 10
    static let fieldButton: CGFloat = 36
    static let plusSize: CGFloat = 19
    static let workingButton: CGFloat = 32
    static let buttonGap: CGFloat = 8
    static let leading: CGFloat = 6
    static let trailing: CGFloat = 9
    static let wordsTop: CGFloat = 12
    static let barEdge: CGFloat = 8
    static let filesSwitchGap: CGFloat = 13
    static let fieldCorner: CGFloat = 26
    // TextKit uses a 24pt line, one point taller than the label it replaces.
    static let barGap: CGFloat = 7
    static let belowWords = barGap + fieldButton + barEdge
    static let keyboardGap: CGFloat = 12

    static func bottomGap(_ inset: CGFloat) -> CGFloat {
        inset < 50 ? fieldBottom - inset : keyboardGap
    }

    /// The dictation bar.
    static let closedHeight: CGFloat = 60
    static let closedMargin = SessionMetrics.dockMargin
    /// The open field and every card above it.
    static let openMargin = SessionMetrics.dockMarginWriting
    static let openCorner: CGFloat = 28
    static let cardCorner: CGFloat = 24
    static let cardGap: CGFloat = 8
    /// A round button: what you see, and what you can touch.
    static let button: CGFloat = 38
    static let closedButton: CGFloat = 40
    static let touch: CGFloat = 44
    static let touchInset = (touch - fieldButton) / 2
    static let tile: CGFloat = 64
    static let tileCorner: CGFloat = 16
    static let tileGap: CGFloat = 8
    /// How many lines the field grows to before its words scroll.
    static let lines = 6
}

struct ComposerPlus: View {
    /// Grey in the field of a new session and a new chat, as on their boards.
    var isQuiet = false

    var body: some View {
        Image("lucide-plus").font(.system(size: ComposerSize.plusSize))
            .foregroundStyle(isQuiet ? ZerosColor.secondary : ZerosColor.ink)
            .frame(width: ComposerSize.touch, height: ComposerSize.touch)
            .contentShape(.rect)
    }
}

struct ComposerGlass: ViewModifier {
    var open = false
    var interactive = false
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: open ? ComposerSize.fieldCorner : ComposerSize.fieldHeight / 2,
                                     style: .continuous)
        if opaque {
            content.background(ZerosColor.surface, in: shape)
                .overlay { shape.strokeBorder(Color("border2"), lineWidth: 1).allowsHitTesting(false) }
        } else {
            content.glassEffect(interactive ? .regular.interactive() : .board, in: shape)
        }
    }
}

extension View {
    func composerClosedRow() -> some View {
        padding(.leading, ComposerSize.leading)
            .padding(.trailing, ComposerSize.trailing)
            .frame(minHeight: ComposerSize.fieldHeight)
    }

    func composerButtonBar(working: Bool = false) -> some View {
        frame(minHeight: ComposerSize.touch)
            .padding(.vertical, -ComposerSize.touchInset)
            .padding(.leading, working ? ComposerSize.leading : ComposerSize.barEdge)
            .padding(.trailing, working ? ComposerSize.trailing : ComposerSize.barEdge)
            .padding(.top, ComposerSize.barGap)
            .padding(.bottom, ComposerSize.barEdge)
    }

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

/// A round button of the field, with a touch target wider than its face.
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
