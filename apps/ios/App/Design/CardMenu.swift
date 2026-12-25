import SwiftUI

// A menu as on the Home board: cards of glass that open over the button and stack as you go into a submenu. Apple's own
// menu folds a submenu away after every choice; here everything stays open until you tap beside the cards.

/// An open submenu: its page, and how far down the card before it the row stands that opened it.
struct MenuCard<Page: Hashable>: Hashable {
    let page: Page
    let row: CGFloat
}

struct CardMenu<Page: Hashable, Rows: View>: View {
    let root: Page
    /// The submenus on top of the first card.
    @Binding var path: [MenuCard<Page>]
    /// The bar's button that opened the menu, in the window. The first card stands on it, from 4 points above.
    let button: CGRect
    var edge = HorizontalEdge.trailing
    var width: CGFloat = 276
    let close: () -> Void
    @ViewBuilder let rows: (Page) -> Rows
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        GeometryReader { space in
            let area = space.frame(in: .global)
            ZStack(alignment: .topLeading) {
                Color.clear.contentShape(.rect).ignoresSafeArea()
                    .onTapGesture(perform: close)
                    .accessibilityElement()
                    .accessibilityLabel("Close menu")
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction(.default, close)
                    .accessibilitySortPriority(-1)
                CardStack(top: max(-4, button.midY - 26 - area.minY), edge: edge,
                          width: typeSize.isAccessibilitySize ? .infinity : width) {
                    ForEach(Array(([root] + path.map(\.page)).enumerated()), id: \.element) { depth, page in
                        card(page, depth: depth)
                            .layoutValue(key: OpenedFrom.self, value: depth == 0 ? 0 : path[depth - 1].row)
                            .zIndex(Double(depth))
                            .transition(CardTransition(still: reduceMotion))
                    }
                }
            }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.3, bounce: 0.12), value: path)
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: width)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { if path.isEmpty { close() } else { path.removeLast() } }
        .onChange(of: path, initial: true) { AccessibilityNotification.ScreenChanged().post() }
    }

    private func card(_ page: Page, depth: Int) -> some View {
        let front = depth == path.count
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) { rows(page) }
                .padding(.vertical, 6)
                .opacity(front ? 1 : 0.45)
        }
        .scrollBounceBehavior(.basedOnSize)
        .coordinateSpace(.named(MenuRow.card))
        .allowsHitTesting(front)
        .accessibilityHidden(!front)
        .modifier(CardSurface(dimmed: !front))
        // What shows of a card behind takes you back to it. Always there: taken away with the card's animation, it would
        // still catch the next tap on a row.
        .overlay {
            Color.clear.contentShape(.rect).onTapGesture { path.removeSubrange(depth...) }
                .allowsHitTesting(!front)
                .accessibilityHidden(true)
        }
    }
}

nonisolated private struct OpenedFrom: LayoutValueKey {
    static let defaultValue: CGFloat = 0
}

/// Places a submenu over the row that opened it, a little wider than the card behind, and moves it up where it would leave
/// the screen. A menu longer than the screen scrolls.
nonisolated private struct CardStack: Layout {
    let top: CGFloat
    let edge: HorizontalEdge
    let width: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY + top
        for (depth, card) in subviews.enumerated() {
            let margin = max(4, 16 - 4 * CGFloat(depth))
            let width = min(width + 8 * CGFloat(depth), bounds.width - 2 * margin)
            if depth > 0 { y += card[OpenedFrom.self] - 8 }
            let ideal = card.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
            let height = min(ideal, bounds.maxY - bounds.minY - top)
            // The first row's card reaches 2 points over the card behind.
            y = max(bounds.minY + top - 2, min(y, bounds.maxY - height))
            card.place(at: CGPoint(x: edge == .leading ? bounds.minX + margin : bounds.maxX - margin - width, y: y),
                       proposal: ProposedViewSize(width: width, height: height))
        }
    }
}

private struct CardSurface: ViewModifier {
    let dimmed: Bool
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 30, style: .continuous)
        content
            .clipShape(shape)
            // Clipping cuts only the picture: rows of a long card, which run on under the safe area, would still take taps.
            .contentShape(shape)
            .background {
                ZStack {
                    // The shadow around the card only, or it would darken the glass from below.
                    shape.fill(.black).shadow(color: .black.opacity(0.5), radius: 25, y: 18)
                        .overlay { shape.blendMode(.destinationOut) }
                        .compositingGroup()
                    shape.fill(.regularMaterial)
                    shape.fill(Color("bg4").opacity(dimmed ? 0 : 0.3))
                }
            }
            .overlay { shape.strokeBorder(ZerosColor.ink.opacity(contrast == .increased ? 0.5 : 0.16), lineWidth: 0.5) }
    }
}

/// Whether a card keeps a column for checks before its icons.
nonisolated private struct MenuChecks: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    nonisolated var menuChecks: Bool {
        get { self[MenuChecks.self] }
        set { self[MenuChecks.self] = newValue }
    }
}

extension View {
    /// The rows of a card in which one can be checked.
    func menuChecks(_ on: Bool) -> some View { environment(\.menuChecks, on) }
}

/// A line of a card: a choice, something to do, or the way into a submenu.
struct MenuRow: View {
    enum Lead {
        /// `besideDiscs`: in a card with letter discs, whose column is a little wider.
        case icon(String, besideDiscs: Bool = false)
        /// The letter disc of an organization.
        case disc(String)
    }

    fileprivate static let card = "menu-card"
    let title: Text
    var lead: Lead?
    var checked = false
    /// Stands in the checks' column, for a row whose neighbours have no icons.
    var mark: String?
    var opens = false
    /// Gets how far down its card the row stands, which a submenu opens from.
    let action: (_ row: CGFloat) -> Void
    @Environment(\.menuChecks) private var checks
    @Environment(\.isEnabled) private var enabled
    @ScaledMetric(relativeTo: .body) private var iconWidth = 20.0
    @ScaledMetric(relativeTo: .body) private var discWidth = 22.0
    @ScaledMetric(relativeTo: .body) private var checkWidth = 16.0
    @State private var row: CGFloat = 0

    var body: some View {
        Button { action(row) } label: {
            HStack(spacing: 10) {
                if checks {
                    // Not a `Group`: without a mark that is no view at all, and the row's words would move over.
                    ZStack {
                        if checked { Image("lucide-check").boardFont(15, weight: .medium, relativeTo: .body) }
                        else if let mark { Image(mark).boardFont(16, relativeTo: .body) }
                    }
                    .frame(width: checkWidth).padding(.trailing, -2)
                }
                switch lead {
                case .icon(let name, let besideDiscs):
                    Image(name).boardFont(18, relativeTo: .body).frame(width: besideDiscs ? discWidth : iconWidth)
                case .disc(let name): AvatarDisc(name: name, side: discWidth).frame(width: discWidth)
                case nil: EmptyView()
                }
                title.font(.body).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                if opens { Image("lucide-chevron-right").boardFont(15, relativeTo: .body) }
            }
            .foregroundStyle(enabled ? ZerosColor.ink : ZerosColor.quiet)
            .opacity(enabled ? 1 : 0.55)
            .padding(.leading, checks ? 12 : 18).padding(.trailing, 16).padding(.vertical, 8)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(MenuRowStyle())
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.card)).minY } action: { row = $0 }
        .accessibilityLabel(title)
        .accessibilityAddTraits(checked ? .isSelected : [])
    }
}

private struct MenuRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background {
            RoundedRectangle(cornerRadius: 22, style: .continuous).padding(.horizontal, 6)
                .foregroundStyle(ZerosColor.ink.opacity(configuration.isPressed ? 0.1 : 0))
        }
    }
}

/// A submenu's first line: its name, which takes you back to the card behind.
struct MenuHead: View {
    let title: Text
    let icon: String
    let back: () -> Void
    @ScaledMetric(relativeTo: .body) private var iconWidth = 20.0

    var body: some View {
        Button(action: back) {
            HStack(spacing: 10) {
                Image(icon).boardFont(18, relativeTo: .body).frame(width: iconWidth)
                title.font(.body.weight(.semibold)).multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image("lucide-chevron-down").boardFont(16, weight: .medium, relativeTo: .body)
            }
            .foregroundStyle(ZerosColor.ink)
            .padding(.leading, 18).padding(.trailing, 16).padding(.vertical, 8)
            .frame(minHeight: 46)
            .contentShape(.rect)
        }
        .buttonStyle(MenuRowStyle())
        .accessibilityLabel(title)
        .accessibilityHint("Goes back")
        .accessibilityAddTraits(.isHeader)
        MenuDivider()
    }
}

struct MenuDivider: View {
    var body: some View {
        Rectangle().fill(ZerosColor.ink.opacity(0.16)).frame(height: 0.5)
            .padding(.vertical, 6).padding(.horizontal, 18)
            .accessibilityHidden(true)
    }
}

/// A quiet line above the rows it speaks of.
struct MenuNote: View {
    let text: LocalizedStringKey

    var body: some View {
        Text(text).font(.footnote).foregroundStyle(ZerosColor.secondary).boardLine(.footnote)
            .padding(.horizontal, 18).padding(.top, 4).padding(.bottom, 6)
    }
}

/// Tells where a view stands in the window.
struct WindowFrame: ViewModifier {
    let changed: (CGRect) -> Void

    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { changed($0) }
    }
}

/// A card on its way out no longer takes a tap: the next one is for what stands behind it.
private struct CardTransition: Transition {
    let still: Bool

    func body(content: Content, phase: TransitionPhase) -> some View {
        content
            .scaleEffect(phase.isIdentity || still ? 1 : 0.9, anchor: .top)
            .opacity(phase.isIdentity ? 1 : 0)
            .allowsHitTesting(phase.isIdentity)
    }
}

/// A menu grows out of its button. With Reduce Motion it fades in place. Closing, it lets a tap through to Home.
struct MenuTransition: Transition {
    let button: CGRect
    let still: Bool

    func body(content: Content, phase: TransitionPhase) -> some View {
        let button = button, scale = phase.isIdentity || still ? 1 : 0.4
        content
            .visualEffect { view, space in
                let area = space.frame(in: .global)
                return view.scaleEffect(scale, anchor: UnitPoint(x: (button.midX - area.minX) / max(1, area.width),
                                                                 y: (button.midY - area.minY) / max(1, area.height)))
            }
            .opacity(phase.isIdentity ? 1 : 0)
            .allowsHitTesting(phase.isIdentity)
    }
}
