import SwiftUI
import ZerosCore

/// The Access board's one layout for getting in and for every screen that says you can't:
/// the icon, a short title, one line if needed, and the action at the bottom.
struct AccessScreen<Actions: View>: View {
    enum Mark { case app, badge(String) }

    let mark: Mark
    let title: String
    var line: LocalizedStringKey?
    var detail: String?
    var toast: AccessNotice?
    var footer = false
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        // The words sit in the middle and the actions at the bottom of one screen. Once the text is too large for
        // one screen it scrolls instead: held to the screen, the largest sizes cut the title short (run 50426178028).
        // The column runs to the screen's bottom edge, so the actions sit where the board puts them, measured from it.
        GeometryReader { proxy in
            ScrollView {
                AccessColumn(height: proxy.size.height) {
                    VStack(spacing: 8) {
                        switch mark {
                        case .app: AppMarkTile().padding(.bottom, 12)
                        case .badge(let image): AccessBadge(image: image).padding(.bottom, 12)
                        }
                        Text(title)
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(ZerosColor.ink)
                            .accessibilityAddTraits(.isHeader)
                        if let line {
                            Text(line).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                        }
                        if let detail {
                            Text(verbatim: detail)
                                .font(.caption.monospaced())
                                .foregroundStyle(ZerosColor.quiet)
                                .padding(.top, 6)
                        }
                    }
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 40)
                    VStack(spacing: 8) {
                        // 18pt between the notice and the button; the capsule draws 2pt inside its 44pt row.
                        if let toast { AccessToast(notice: toast).padding(.bottom, 8) }
                        actions()
                        // The footer's words sit 14pt under the button, their 44pt targets reaching up to it.
                        if footer { AccessFooter().padding(.top, -8) }
                    }
                    .padding(.horizontal, 24)
                    // As on the board: the last control ends 37pt above the screen's edge, the footer's words 38pt.
                    .padding(.bottom, footer ? 24 : 37)
                }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .background(ZerosColor.canvas)
    }
}

/// The access screen's two parts, the words and then the actions, each at its full height. In the given height the
/// actions sit at the bottom and the words in the middle of the space above them. When the parts need more than that
/// height the column takes what they need, with the least space around the words, and its scroll view shows the rest.
private struct AccessColumn: Layout {
    let height: CGFloat
    /// The least space above the words, and between them and the actions.
    private let gap: CGFloat = 24

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        let parts = partHeights(subviews, width: width).reduce(0, +)
        return CGSize(width: width, height: max(height, parts + gap * 2))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let heights = partHeights(subviews, width: bounds.width)
        let space = max(gap, (bounds.height - heights.reduce(0, +)) / 2)
        var top = bounds.minY + space
        for (subview, part) in zip(subviews, heights) {
            subview.place(at: CGPoint(x: bounds.midX, y: top), anchor: .top,
                          proposal: ProposedViewSize(width: bounds.width, height: part))
            top += part + space
        }
    }

    private func partHeights(_ subviews: Subviews, width: CGFloat) -> [CGFloat] {
        subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
    }
}

/// The screen's one action: a full-width light capsule, as on the board. A screen whose action only checks again
/// (No organization) gives it the quiet glass instead.
struct AccessButton: View {
    let title: LocalizedStringKey
    var identifier: String?
    /// Progress shows on the button itself, as on the board's Signing in state.
    var busy = false
    var prominent = true
    let action: () -> Void

    var body: some View {
        if prominent {
            Button(action: action) { label(ZerosColor.canvas, weight: .semibold) }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
                .tint(ZerosColor.ink)
                .accessibilityIdentifier(identifier ?? "")
        } else {
            Button(action: action) { label(ZerosColor.ink, weight: .medium) }
                .buttonStyle(.glass)
                .controlSize(.large)
                .accessibilityIdentifier(identifier ?? "")
        }
    }

    /// The 17pt title on the board's 52pt capsule: the large control's padding around one line of text.
    private func label(_ ink: Color, weight: Font.Weight) -> some View {
        HStack(spacing: 10) {
            if busy { ProgressView().tint(ink) }
            Text(title).fontWeight(weight)
        }
        .foregroundStyle(ink)
        .frame(maxWidth: .infinity)
    }
}

/// The quiet way out under the action, as on the board's Access removed and No organization screens.
struct AccessSignOut: View {
    let account: NativeAccount

    var body: some View {
        Button("Sign out") { Task { await account.logout(.current) } }
            .foregroundStyle(Color("accent-text"))
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(.rect)
            .disabled(account.working)
    }
}

/// The app icon as a tile: the Alpha app shows its peach mark, Production the white one.
struct AppMarkTile: View {
    @ScaledMetric(relativeTo: .title) private var size: CGFloat = 72

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.224, style: .continuous)
        shape
            .fill(LinearGradient(colors: [Color(white: 0.18), Color(white: 0.10)], startPoint: .top, endPoint: .bottom))
            .overlay { shape.strokeBorder(.white.opacity(0.10), lineWidth: 1) }
            .overlay { Image(mark).resizable().scaledToFit() }
            .frame(width: size, height: size)
            .shadow(color: .black.opacity(0.45), radius: 1, y: 1)
            .accessibilityHidden(true)
    }

    private var mark: String {
        AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "") == .production ? "app-mark" : "app-mark-alpha"
    }
}

/// A Lucide icon in a quiet round badge, for the screens that say you can't.
struct AccessBadge: View {
    let image: String
    @ScaledMetric(relativeTo: .title) private var size: CGFloat = 56

    var body: some View {
        Image(image)
            .font(.title3)
            .foregroundStyle(ZerosColor.secondary)
            .frame(width: size, height: size)
            .background(ZerosColor.ink.opacity(0.06), in: .circle)
            .overlay { Circle().strokeBorder(ZerosColor.ink.opacity(0.06), lineWidth: 0.5) }
            .accessibilityHidden(true)
    }
}

/// What the notice above the button says: why the last try didn't finish, or that there's no connection.
struct AccessNotice {
    let text: LocalizedStringResource
    var offline = false
}

/// One short notice above the button, in the app's one notice style: a quiet capsule with tone only on the icon, red
/// for a refused sign-in and grey for no connection, as on the board.
struct AccessToast: View {
    let notice: AccessNotice

    var body: some View {
        NoticeCapsule(icon: notice.offline ? "lucide-wifi-off" : "lucide-circle-alert",
                      tone: notice.offline ? ZerosColor.secondary : Color("red-text")) {
            Text(notice.text)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("access-toast")
    }
}

/// "Terms · Privacy" as one quiet line, each word still a full-size target.
struct AccessFooter: View {
    var body: some View {
        HStack(spacing: 0) {
            link("Terms", "https://zeros.build/terms")
            // A drawn dot, not the "·" glyph: the glyph's few pixels fail the contrast audit at any colour.
            Circle().fill(ZerosColor.quiet).frame(width: 3, height: 3).accessibilityHidden(true)
            link("Privacy", "https://zeros.build/privacy")
        }
        .font(.caption)
    }

    private func link(_ title: LocalizedStringKey, _ address: String) -> some View {
        Link(destination: URL(string: address)!) {
            Text(title)
                .foregroundStyle(ZerosColor.secondary)
                .padding(.horizontal, 3)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(.rect)
        }
    }
}

/// A signed-in launch, as on the Access board's Opening the app: the icon for a moment, then Home. No words.
struct OpeningScreen: View {
    var body: some View {
        VStack(spacing: 28) {
            AppMarkTile()
            ProgressView()
                .tint(ZerosColor.secondary)
                .accessibilityLabel("Opening")
        }
        .padding(.bottom, 40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ZerosColor.canvas)
    }
}

/// A screen that replaces the app while you're still signed in, with the account avatar in the corner as on the
/// Access board. It opens Settings, as the avatar on Home does.
struct AccessAccountFrame<Content: View>: View {
    let session: SessionStore
    @ViewBuilder let content: () -> Content
    @State private var settingsOpen = false

    var body: some View {
        NavigationStack {
            content()
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        // The violet letter avatar in the bar's glass circle, as on Home.
                        Button { settingsOpen = true } label: { AvatarDisc(name: name) }
                        .accessibilityLabel("Account")
                        .accessibilityIdentifier("access-account")
                    }
                }
                .navigationDestination(isPresented: $settingsOpen) { SettingsView(session: session) }
        }
    }

    private var name: String {
        guard let user = session.identity.value?.user else { return "" }
        return user.displayName ?? user.email
    }
}

/// Access to the organization on screen ended, as on the Access board: its saved data is gone from this iPhone, and
/// you switch to another organization or sign out. With no organization left, Check again reads the account.
struct AccessRemovedScreen: View {
    let session: SessionStore
    let name: String
    @State private var switching = false

    var body: some View {
        AccessScreen(mark: .badge("lucide-lock"), title: title, line: "Ask an owner if this is a mistake.") {
            if session.organizations.isEmpty {
                AccessButton(title: "Check again", prominent: false) { Task { await session.checkAgain() } }
                    .disabled(session.identity.loading)
            } else {
                AccessButton(title: "Switch organization", identifier: "switch-organization") { switching = true }
                    .confirmationDialog("Switch organization", isPresented: $switching, titleVisibility: .visible) {
                        ForEach(session.organizations, id: \.id) { organization in
                            Button { session.select(organization.id) } label: { Text(verbatim: organization.name) }
                        }
                        Button("Cancel", role: .cancel) {}
                    }
            }
            if let native = session.native { AccessSignOut(account: native) }
        }
    }

    private var title: String {
        name.isEmpty ? String(localized: "No access to this organization") : String(localized: "No access to \(name)")
    }
}
