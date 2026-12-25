import SwiftUI

// The boards' shared look: one place for the sizes and shapes every screen repeats, so a list, a notice or the
// composer reads the same wherever it appears.

/// A board size between the text styles (the 14pt of a notice or the queue card), scaled with the nearest style so it
/// still follows Dynamic Type.
private struct BoardFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    private let weight: Font.Weight
    private let design: Font.Design

    init(size: CGFloat, weight: Font.Weight, design: Font.Design, style: Font.TextStyle) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
        self.weight = weight
        self.design = design
    }

    func body(content: Content) -> some View {
        content.font(.system(size: size, weight: weight, design: design))
    }
}

extension View {
    func boardFont(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default,
                   relativeTo style: Font.TextStyle = .subheadline) -> some View {
        modifier(BoardFont(size: size, weight: weight, design: design, style: style))
    }

    /// A line of words as high as on the boards, 22 points for the body, 20 for the subheadline and 18 for the footnote,
    /// since Apple's own lines are lower. It grows with the text size.
    func boardLine(_ style: Font.TextStyle = .subheadline) -> some View {
        modifier(BoardLine(height: style == .body ? 22 : style == .footnote ? 18 : 20, style: style))
    }

    /// Apple's glass with the boards' grey on it: by itself it is darker than drawn on iOS 26 and lighter on iOS 27. Its
    /// edge is drawn for iOS 26 only: iOS 27 gives the glass a bright one.
    func boardGlass(_ glass: Glass = .regular, in shape: some InsettableShape) -> some View {
        background {
            ZStack {
                shape.fill(ZerosColor.canvas.opacity(0.7))
                shape.fill(ZerosColor.ink.opacity(0.075))
                if #unavailable(iOS 27) { shape.strokeBorder(ZerosColor.ink.opacity(0.16), lineWidth: 0.5) }
            }
        }
        .glassEffect(glass, in: shape)
    }
}

extension CGFloat {
    /// Home's first line starts 4 points under the bar's buttons, as on the board; Apple's bar ends 10 points under them.
    static let homeListTop: CGFloat = -6
}

extension View {
    /// The list's first row, moved up to `homeListTop` by being shorter. Moved by a negative content margin, the list
    /// would lose the row when you pull it down.
    func homeFirstRow(_ first: Bool = true) -> some View { padding(.top, first ? .homeListTop : 0) }
}

private struct BoardLine: ViewModifier {
    @ScaledMetric private var height: CGFloat

    init(height: CGFloat, style: Font.TextStyle) { _height = ScaledMetric(wrappedValue: height, relativeTo: style) }

    func body(content: Content) -> some View { content.frame(minHeight: height) }
}

/// The boards' screen title: 28pt bold under the bar at the 20pt margin, scrolling with the list. Paired with
/// `headingTitle`, which names the screen in the bar once this has scrolled away.
struct ScreenHeading: View {
    let title: Text
    var top: CGFloat = 2
    var bottom: CGFloat = 10

    var body: some View {
        title.font(.title.bold()).foregroundStyle(ZerosColor.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
            .listRowInsets(EdgeInsets(top: top, leading: 20, bottom: bottom, trailing: 20))
            .listRowSeparator(.hidden)
            .listRowBackground(ZerosColor.canvas)
    }
}

private struct HeadingTitle: ViewModifier {
    let title: String
    @State private var scrolled = false

    func body(content: Content) -> some View {
        content
            // The list starts right under the bar, as on the boards; iOS 26 adds its own margin otherwise.
            .contentMargins(.top, 0, for: .scrollContent)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.contentInsets.top > 30
            } action: { _, now in
                scrolled = now
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(verbatim: title).font(.headline).foregroundStyle(ZerosColor.ink)
                        .opacity(scrolled ? 1 : 0)
                        .accessibilityHidden(!scrolled)
                }
            }
    }
}

extension View {
    /// A list with a `ScreenHeading` row: the bar stays empty until the heading scrolls under it, then names the screen.
    func headingTitle(_ title: String) -> some View {
        modifier(HeadingTitle(title: title))
    }

    /// A row on the canvas as the boards draw lists: the 20pt margin, and a hairline from the row's leading edge to the
    /// screen's edge between rows only. `last` drops the line under a group's last row; `edge` runs it the full width
    /// instead, as under each group of Settings.
    func boardRow(last: Bool = false, edge: Bool = false, vertical: CGFloat = 0) -> some View {
        listRowInsets(EdgeInsets(top: vertical, leading: 20, bottom: vertical, trailing: 20))
            .listRowBackground(ZerosColor.canvas)
            .listRowSeparatorTint(ZerosColor.ink.opacity(0.08))
            .listRowSeparator(.hidden, edges: .top)
            .listRowSeparator(last && !edge ? .hidden : .visible, edges: .bottom)
            .alignmentGuide(.listRowSeparatorLeading) { _ in edge && last ? -20 : 0 }
    }
}

/// A group's title in a plain list, as the boards set it: quiet 15pt text at the margin with room above. A plain list
/// pins headers on a band of its own colour, so the header brings the canvas edge to edge.
struct BoardSectionTitle: View {
    private let title: Text
    private let top: CGFloat
    private let bottom: CGFloat

    init(title: LocalizedStringKey, top: CGFloat = 20, bottom: CGFloat = 6) {
        self.title = Text(title)
        self.top = top
        self.bottom = bottom
    }

    /// A title the caller has already localized.
    init(verbatim title: String, top: CGFloat = 20, bottom: CGFloat = 6) {
        self.title = Text(verbatim: title)
        self.top = top
        self.bottom = bottom
    }

    var body: some View {
        title.font(.subheadline).foregroundStyle(ZerosColor.quiet).textCase(nil)
            .padding(.horizontal, 20).padding(.top, top).padding(.bottom, bottom)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ZerosColor.canvas)
            .listRowInsets(EdgeInsets())
            // Set as a row, as on Support, the row's own background showed as a dark band around it.
            .listRowBackground(ZerosColor.canvas)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The boards' small Lucide chevron at a row's end, in place of the system's heavier one.
struct RowChevron: View {
    var image = "lucide-chevron-right"

    var body: some View {
        Image(image).font(.caption).foregroundStyle(ZerosColor.quiet).accessibilityHidden(true)
    }
}

/// The composer's round + and mic, as on the boards: a quiet 40pt disc inside a 44pt target (36pt on the chat's
/// writing card).
struct ComposerDisc: View {
    let image: String
    var side: CGFloat = 40

    var body: some View {
        Image(image).font(side < 40 ? .callout : .body).foregroundStyle(ZerosColor.ink)
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(0.10), in: .circle)
            .frame(width: 44, height: 44)
            .contentShape(.circle)
            .accessibilityHidden(true)
    }
}

/// Send and Stop: a light 40pt disc (42 for Stop, 38 for Send on the chat's writing card) with a dark arrow or square,
/// inside a 44pt target. Stopping turns it into a quiet disc with a spinner, as on the Send board.
struct ComposerAction: View {
    enum Kind { case send, stop, stopping }
    let kind: Kind
    var side: CGFloat = 40

    var body: some View {
        Group {
            switch kind {
            case .send:
                Image(systemName: "arrow.up").font(side < 40 ? .callout.weight(.semibold) : .body.weight(.semibold))
                    .foregroundStyle(ZerosColor.canvas)
                    .frame(width: side, height: side)
                    .background(ZerosColor.ink, in: .circle)
            case .stop:
                RoundedRectangle(cornerRadius: 4).fill(ZerosColor.canvas).frame(width: 14, height: 14)
                    .frame(width: 42, height: 42)
                    .background(ZerosColor.ink, in: .circle)
            case .stopping:
                ProgressView().tint(ZerosColor.ink)
                    .frame(width: 42, height: 42)
                    .background(ZerosColor.ink.opacity(0.12), in: .circle)
            }
        }
        .frame(width: 44, height: 44)
        .contentShape(.circle)
    }
}

/// The queue card as the Send and New workspace boards draw it, above the composer: a solid card with a hairline edge
/// and a soft shadow, 8pt inside the composer's edges. Not glass: glass makes its small text vibrant, and that fails the
/// contrast audit.
private struct QueueCardSurface: ViewModifier {
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        content
            .clipShape(shape)
            .background {
                shape.fill(ZerosColor.surface)
                    .shadow(color: .black.opacity(scheme == .dark ? 0.28 : 0.10), radius: 9, y: 6)
            }
            .overlay { shape.strokeBorder(ZerosColor.ink.opacity(scheme == .dark ? 0.14 : 0.10), lineWidth: 1) }
            .padding(.horizontal, 8)
    }
}

extension View {
    func queueCardSurface() -> some View {
        modifier(QueueCardSurface())
    }
}

/// The queue card's parts, as on the boards: a 13pt icon in an 18pt column, a 14pt title and its quieter line, the
/// card's one action as accent text, and the small chevron that opens and closes it.
enum QueueCardStyle {
    /// The icon's column, the gap after it, and so where the title starts: 38pt in from the card's edge.
    static let lead: CGFloat = 13
    static let icon: CGFloat = 18
    static let gap: CGFloat = 7
    static let words = lead + icon + gap

    /// The card's one action, as accent text in a full-size target.
    static func action(_ title: LocalizedStringKey, id: String, disabled: Bool = false,
                       perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(title).boardFont(14, weight: .medium).foregroundStyle(Color("accent-text"))
                .padding(.horizontal, 4)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .accessibilityIdentifier(id)
    }

    /// The small Lucide chevron: up while closed, as the card opens upward.
    static func chevron(open: Bool) -> some View {
        Image(open ? "lucide-chevron-down" : "lucide-chevron-up").font(.caption2).foregroundStyle(ZerosColor.quiet)
            .accessibilityHidden(true)
    }
}

/// A queued message in an opened card, as on the boards: the grip, the words, and its 14pt and 13pt icon actions,
/// under a hairline. The words wrap rather than truncate, since a truncated line fails the clipped-text audit.
struct QueueCardMessage<Actions: View>: View {
    let text: String
    let attachments: [String]
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        HStack(spacing: 0) {
            Image("lucide-grip-horizontal").font(.caption2).foregroundStyle(ZerosColor.quiet)
                .frame(width: QueueCardStyle.icon).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                if !text.isEmpty { Text(verbatim: text).boardFont(14).foregroundStyle(ZerosColor.ink) }
                if !attachments.isEmpty {
                    Label(attachments.formatted(.list(type: .and)), image: "lucide-image")
                        .boardFont(13).foregroundStyle(ZerosColor.secondary)
                }
            }
            // The row opens a context menu, so its words are a touch target: one element, at least 44pt tall.
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, QueueCardStyle.gap)
            .contentShape(.rect)
            .accessibilityElement(children: .combine)
            actions().foregroundStyle(ZerosColor.secondary)
        }
        .padding(.leading, QueueCardStyle.lead)
        .overlay(alignment: .top) { Rectangle().fill(ZerosColor.ink.opacity(0.08)).frame(height: 1) }
        .listRowInsets(EdgeInsets())
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
    }
}

/// One of a queued message's icon actions: a 13pt Lucide glyph in a full-size target.
struct QueueCardIcon: View {
    let image: String
    let label: LocalizedStringKey
    let perform: () -> Void

    var body: some View {
        Button(action: perform) {
            Image(image).font(.footnote).frame(width: 44, height: 44).contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }
}

/// The app's one notice, as the boards draw it: a quiet 40pt capsule with tone only on the icon, and at most one text
/// action in the accent colour. The capsule keeps a 44pt row, so its action is a full-size target.
struct NoticeCapsule<Message: View>: View {
    let icon: String
    var tone: Color = ZerosColor.secondary
    var actionTitle: LocalizedStringKey?
    var action: (() -> Void)?
    @ViewBuilder let message: () -> Message

    var body: some View {
        HStack(spacing: 10) {
            Image(icon).font(.footnote).foregroundStyle(tone).accessibilityHidden(true)
            message().boardFont(14).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle).boardFont(14, weight: .medium).foregroundStyle(Color("accent-text"))
                        .padding(.horizontal, 4)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, 12).padding(.trailing, actionTitle == nil ? 14 : 6)
        .frame(minHeight: 44)
        .background {
            Capsule().fill(ZerosColor.ink.opacity(0.06))
                .overlay { Capsule().strokeBorder(ZerosColor.ink.opacity(0.07), lineWidth: 1) }
                .padding(.vertical, 2)
        }
    }
}

/// A quiet line above the composer, as the Send board writes what happened to a stop or a send: a 13pt icon with tone
/// only on it, 14pt words, and at most one action in accent text right after them.
struct QuietLine: View {
    let text: Text
    let image: String
    var tone: Color = ZerosColor.quiet
    var actionTitle: LocalizedStringKey?
    var actionID = ""
    var action: (() -> Void)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(image).font(.footnote).foregroundStyle(tone).accessibilityHidden(true)
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                text.boardFont(14).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let actionTitle, let action {
                    Button(action: action) {
                        Text(actionTitle).boardFont(14, weight: .medium).foregroundStyle(Color("accent-text"))
                            .padding(.horizontal, 5).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(actionID)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 7)
        .frame(minHeight: 32)
        // The action stays its own button for VoiceOver; a line without one reads as one sentence.
        .accessibilityElement(children: action == nil ? .combine : .contain)
    }
}

/// A place with nothing to show, as on the Home board: one quiet line at the same height on every screen, and at most one
/// small button.
struct QuietScreen: View {
    let line: LocalizedStringKey
    var button: LocalizedStringKey?
    /// What the button asked for is under way: the loader stands in its words' place.
    var busy = false
    var action: () -> Void = {}
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var since: Date?

    var body: some View {
        GeometryReader { space in
            let whole = space.size.height + space.safeAreaInsets.top + space.safeAreaInsets.bottom
            VStack(spacing: 14) {
                Text(line).font(.body).foregroundStyle(ZerosColor.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .boardLine(.body)
                if let button {
                    Button(action: action) {
                        Text(button).font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.ink)
                            .opacity(since == nil ? 1 : 0)
                            .overlay { if let since { RunStream(phase: 0, since: since) } }
                            .multilineTextAlignment(.center)
                            // Large text can need two lines, whose corners would touch the round ends.
                            .padding(.horizontal, typeSize.isAccessibilitySize ? 22 : 18)
                            .padding(.vertical, typeSize.isAccessibilitySize ? 10 : 0)
                            .frame(minWidth: 140, minHeight: 36)
                            .boardGlass(.regular.interactive(), in: .capsule)
                            .padding(.vertical, 4)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .onChange(of: busy, initial: true) { _, busy in since = busy ? Date() : nil }
                }
            }
            .padding(.horizontal, 32)
            .frame(maxWidth: .infinity)
            // The board's 386 of 844 points, measured from the top of the screen; higher where large text needs the room.
            .padding(.top, max(0, whole * (typeSize.isAccessibilitySize ? 0.22 : 386 / 844) - space.safeAreaInsets.top))
        }
    }
}

/// Home's one notice, as on the board: a small glass pill in the middle under the bar, which scrolls with the list.
struct HomeNoticePill: View {
    /// Its row in the list.
    static let row = "home-notice"
    static let height: CGFloat = 52
    let notice: HomeNotice
    let retry: () -> Void

    var body: some View {
        Group {
            if notice == .notUpToDate {
                Button(action: retry) { pill(.regular.interactive()) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Not up to date. Try again")
            } else {
                pill(.regular)
            }
        }
        .padding(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 16))
        .frame(maxWidth: .infinity)
    }

    private func pill(_ glass: Glass) -> some View {
        NoticePill(words: notice.words, glass: glass)
            // Lower than a touch target by itself.
            .padding(.vertical, 4)
            .contentShape(.rect)
    }
}

/// A few quiet words on glass.
struct NoticePill: View {
    let words: String
    var glass = Glass.regular

    var body: some View {
        Text(verbatim: words).font(.subheadline).foregroundStyle(ZerosColor.secondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .frame(minHeight: 36)
            .boardGlass(glass, in: .capsule)
    }
}

/// The letter avatar, drawn as on the boards: the initial on a quiet grey disc. Drawn, not set as text, since a bar item
/// caps text size and a capped letter fails the Dynamic Type audit.
struct AvatarDisc: View {
    let name: String
    var side: CGFloat = 34
    /// The letter's size, as a share of the disc.
    var share: CGFloat = 0.44

    var body: some View {
        let letter = Self.initial(name)
        Canvas { context, size in
            let disc = Path(ellipseIn: CGRect(origin: .zero, size: size))
            context.fill(disc, with: .color(Color("bg4")))
            let text = context.resolve(Text(verbatim: letter)
                .font(.system(size: size.width * share, weight: .semibold))
                .foregroundStyle(ZerosColor.secondary))
            context.draw(text, at: CGPoint(x: size.width / 2, y: size.height / 2))
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }

    /// The first letter of a name, as the avatar shows it; a dot for an empty name.
    static func initial(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "·"
    }
}

private struct BoardBottomBar<Bar: View>: ViewModifier {
    let solid: CGFloat
    let bar: () -> Bar
    /// The screen's own bottom inset: the home indicator's, or the keyboard's while it shows.
    @State private var bottom: CGFloat = 0
    /// How far above the bar the list starts to fade.
    private static var fade: CGFloat { 46 }

    func body(content: Content) -> some View {
        content
            // iOS's own soft edge lets rows show through beside the bar's buttons; on the board nothing does.
            .scrollEdgeEffectHidden(true, for: .bottom)
            .scrollEdgeEffectStyle(.soft, for: .top)
            // At its end the last row stands clear of the fade.
            .contentMargins(.bottom, Self.fade, for: .scrollContent)
            // Not a safeAreaBar: on iOS 26 a text field in one takes the focus without its FocusState ever saying so.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bar().padding(.bottom, BottomGap.of(bottom))
                    .frame(maxWidth: .infinity)
                    .background {
                        VStack(spacing: 0) {
                            LinearGradient(colors: [ZerosColor.canvas.opacity(0), ZerosColor.canvas],
                                           startPoint: .top, endPoint: .bottom).frame(height: Self.fade + solid)
                            ZerosColor.canvas
                        }
                        .padding(.top, -Self.fade)
                        .ignoresSafeArea(edges: .bottom)
                        .allowsHitTesting(false)
                    }
            }
            .readsBottomInset(into: $bottom)
    }
}

extension View {
    /// The boards' bottom bar over a list: the content fades into the canvas and is gone `solid` below the bar's top, and
    /// the bar sits 25pt from the screen's edge.
    func boardBottomBar<Bar: View>(solid: CGFloat = 19, @ViewBuilder _ bar: @escaping () -> Bar) -> some View {
        modifier(BoardBottomBar(solid: solid, bar: bar))
    }
}

/// How far a bottom bar sits above the safe area. The boards put the composer 25pt from the screen's edge, inside a
/// home indicator's 34pt; above a keyboard, or on an iPhone with a Home button, it keeps 8pt.
nonisolated enum BottomGap {
    static func of(_ safeBottom: CGFloat) -> CGFloat {
        safeBottom > 0 && safeBottom < 50 ? 25 - safeBottom : 8
    }
}

extension View {
    /// Reads the screen's bottom inset for `BottomGap`, in whole points, on a view the gap doesn't move: the screen
    /// itself, or a list under its bar. Read on the bar the gap pads, each new gap moved the bar by a hair and so changed
    /// the inset again; at some text sizes the screen never settled, and the accessibility audit of the waiting screen
    /// and the plan chat ran out of time (run 50521543256).
    func readsBottomInset(into inset: Binding<CGFloat>) -> some View {
        onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom.rounded() } action: { inset.wrappedValue = $0 }
    }
}
