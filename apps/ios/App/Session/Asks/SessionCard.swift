import SwiftUI
import ZerosCore

// The parts every card above the message field is made of: Apple's glass, Apple's buttons, one place for the sizes.

nonisolated enum SessionCardMetrics {
    static let radius: CGFloat = 26
    static let smallRadius: CGFloat = 24
    static let padding: CGFloat = 14
    static let gap: CGFloat = 12
    static let codeRadius: CGFloat = 12
}

/// A card on Apple's glass. The glass stands behind the words instead of around them: around them Apple makes small
/// text see-through, and that fails the contrast check.
struct SessionCard<Content: View>: View {
    var radius = SessionCardMetrics.radius
    var spacing = SessionCardMetrics.gap
    var padding = EdgeInsets(top: SessionCardMetrics.padding, leading: SessionCardMetrics.padding,
                             bottom: SessionCardMetrics.padding, trailing: SessionCardMetrics.padding)
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background { SessionCardGlass(radius: radius) }
            .accessibilityElement(children: .contain)
    }
}

struct SessionCardGlass: View {
    let radius: CGFloat

    var body: some View { Color.clear.glassEffect(.board, in: .rect(cornerRadius: radius)) }
}

/// A card's title, with what stands small in its corner: "2 of 3", or the time that is left.
struct SessionCardTitle<Corner: View>: View {
    let title: Text
    @ViewBuilder let corner: Corner

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            title.font(.body.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            corner.boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary).monospacedDigit()
        }
        .padding(.horizontal, 2)
    }
}

extension SessionCardTitle where Corner == EmptyView {
    init(_ title: Text) { self.init(title: title) { EmptyView() } }
}

/// The quiet words under a card's title or box. Red when something went wrong.
struct SessionCardNote: View {
    let text: Text
    var bad = false
    var size: CGFloat = 15

    var body: some View {
        text.boardFont(size).foregroundStyle(bad ? ZerosColor.deletionText : ZerosColor.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 2)
    }
}

extension ZerosColor {
    /// The tint of a card's quiet buttons. Apple's bordered style thins it once more, so full ink comes out too light.
    static let quietButton = ink.opacity(0.45)
    static let formLabel = ink.opacity(0.64)
    /// iOS 27's lighter glass needs stronger contrast for secondary text.
    static let quietInRows: Color = if #available(iOS 27, *) { formLabel } else { secondary }
}

extension AnyTransition {
    /// A card that comes, goes or changes its size. What goes fades at once: the place above the message field shrinks from
    /// its top, and would carry a slow one down behind the field and out below it.
    static var sessionCard: AnyTransition {
        .asymmetric(insertion: .opacity, removal: .opacity.animation(.easeOut(duration: 0.1)))
    }
}

/// Apple's button in a card, 44 high: the bright one for the answer you most likely want, the quiet one for the others.
struct SessionCardButton: View {
    let title: Text
    var bright = false
    /// As wide as its words; the others share the row.
    var fits = false
    /// 36 high, beside the words of a small card.
    var small = false
    var id = ""
    let action: () -> Void

    var body: some View {
        let button = Button(action: action) {
            SessionCardButtonLabel(title: title, bright: bright, small: small)
                .frame(maxWidth: fits || small ? nil : .infinity)
        }
        .buttonBorderShape(.capsule)
        .tint(bright ? ZerosColor.ink : ZerosColor.quietButton)
        .accessibilityIdentifier(id)
        Group {
            if bright { button.buttonStyle(.borderedProminent) } else { button.buttonStyle(.bordered) }
        }
        .sessionCardTarget(small: small)
    }
}

/// The words in a card's button, also in one that opens a menu.
struct SessionCardButtonLabel: View {
    let title: Text
    var bright = false
    var small = false
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        title.boardFont(small ? 15 : 16, weight: .semibold, relativeTo: .callout)
            .foregroundStyle(!enabled ? ZerosColor.secondary : bright ? ZerosColor.canvas : ZerosColor.ink)
            .lineLimit(1).minimumScaleFactor(0.8)
            .frame(minHeight: small ? 22 : 30)
            // Such a frame gives in where its card is short of room, and large words then stood out of the small button. The
            // big one holds them, and what stands above it needs the room more.
            .fixedSize(horizontal: false, vertical: small)
    }
}

extension View {
    /// A menu that looks like a card's small button. Its label is `SessionCardButtonLabel`.
    func sessionCardSmallMenu() -> some View {
        menuOrder(.fixed)
            .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(ZerosColor.quietButton)
            .fixedSize()
            .sessionCardTarget(small: true)
    }

    /// A small button keeps a full-size target without making its card higher.
    func sessionCardTarget(small: Bool) -> some View {
        padding(.vertical, small ? 4 : 0).contentShape(.rect).padding(.vertical, small ? -4 : 0)
    }
}

/// The round "…" with Apple's menu.
struct SessionCardMenu<Items: View>: View {
    var label: LocalizedStringKey = "More ways"
    var id = "ask-more"
    @ViewBuilder let items: () -> Items

    var body: some View {
        Menu(content: items) {
            Image("lucide-ellipsis").font(.body).foregroundStyle(ZerosColor.ink).frame(width: 20, height: 30)
                // The circle stays the same size at accessibility text sizes.
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
        .buttonStyle(.bordered).buttonBorderShape(.circle).tint(ZerosColor.quietButton)
        .menuOrder(.fixed)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }
}

/// A command, an address or a path, as it is. A long one scrolls in its own box.
struct SessionCodeBox: View {
    let text: String

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            // The largest words scroll with their card, which has one scroll then, not one in another.
            if typeSize.isAccessibilitySize {
                words
            } else {
                ScrollView { words }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: 160).fixedSize(horizontal: false, vertical: true)
            }
        }
        .background(Color.black.opacity(0.3), in: .rect(cornerRadius: SessionCardMetrics.codeRadius))
    }

    private var words: some View {
        Text(verbatim: text).boardFont(13, design: .monospaced, relativeTo: .footnote).lineSpacing(3)
            .foregroundStyle(ZerosColor.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 10)
    }
}

struct SessionCardRows<Content: View>: View {
    var spacing: CGFloat = 0
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .padding(.horizontal, 2)
    }
}

struct SessionHairline: View {
    var body: some View { Rectangle().fill(ZerosColor.ink.opacity(0.16)).frame(height: 0.5).accessibilityHidden(true) }
}

/// A row of buttons that stands one under the other at the largest text sizes.
struct SessionCardActions<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        layout { content }
    }
}

/// What went wrong with an answer, in the words of a card's red line.
enum SessionAnswerProblem {
    static func words(_ state: LiveAskSession.AnswerState?) -> String? {
        switch state {
        case .unconfirmed: String(localized: "Your answer didn’t arrive.")
        case .refused(let message): String(message.prefix(300))
        case .sending, .expired, nil: nil
        }
    }

    static func text(_ state: LiveAskSession.AnswerState?) -> Text? { words(state).map { Text(verbatim: $0) } }
}

extension View {
    /// While an answer is on its way the card is a little fainter and takes no second one.
    func sessionAnswering(_ state: LiveAskSession.AnswerState?) -> some View {
        let away = state == .sending || state == .expired
        return opacity(away ? 0.8 : 1).allowsHitTesting(!away)
    }
}

/// A card's words over its buttons. When the whole card would be higher than `maxHeight`, as with large text, the words
/// scroll and the buttons stay in sight.
struct SessionCardFit<Words: View, Buttons: View>: View {
    let maxHeight: CGFloat
    /// The ask whose words say what a button allows. At the largest text sizes the buttons then come behind them in the same
    /// scroll: in sight they would leave no room for a command, and nobody may allow what they can't read. The next ask
    /// begins at its own words, not where the last one was scrolled to.
    var readsFirst: String?
    @ViewBuilder let words: Words
    @ViewBuilder let buttons: Buttons
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let behind = readsFirst != nil && typeSize.isAccessibilitySize
        VStack(alignment: .leading, spacing: SessionCardMetrics.gap) {
            ScrollView {
                VStack(alignment: .leading, spacing: SessionCardMetrics.gap) {
                    words
                    if behind { buttons }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicatorsFlash(onAppear: behind)
            .id(behind ? readsFirst : nil)
            if !behind { buttons }
        }
        .frame(maxHeight: maxHeight - 2 * SessionCardMetrics.padding)
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// Words that are whole at every text size: past a third of the screen over the keyboard they scroll, on a small iPhone
/// sooner, so that the card ends under the title.
struct SessionLargeWords<Words: View>: View {
    /// What else the card holds from top to bottom, at the largest size.
    var rest: CGFloat = 0
    @ViewBuilder let words: Words
    @Environment(\.sessionSmallCardRoom) private var room

    var body: some View {
        ScrollView { words }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: room > 0 ? min(150, max(60, room - rest)) : 150).fixedSize(horizontal: false, vertical: true)
    }
}

extension DynamicTypeSize {
    /// How many lines a small card gives to words that it cuts at the usual text sizes. Large ones are never cut.
    func sessionLines(_ usual: Int) -> Int? { isAccessibilitySize ? nil : self >= .xxLarge ? usual + 2 : usual }
}

/// A folded card while the keyboard is up: a few words and one button, one under the other at the largest text sizes.
struct SessionSmallCard<Words: View, Action: View>: View {
    @ViewBuilder let words: Words
    @ViewBuilder let button: Action
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 10))
        let lines = VStack(alignment: .leading, spacing: 2) { words }.frame(maxWidth: .infinity, alignment: .leading)
        SessionCard(radius: SessionCardMetrics.smallRadius,
                    padding: EdgeInsets(top: 11, leading: 16, bottom: 11, trailing: 11)) {
            layout {
                if typeSize.isAccessibilitySize { SessionLargeWords(rest: 96) { lines } } else { lines }
                button
            }
        }
    }
}
