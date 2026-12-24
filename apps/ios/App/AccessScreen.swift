import SwiftUI
import ZerosCore

/// The first screen, as on the Access board: the mark in the middle of the screen, where the start leaves it, and one
/// way in at the bottom.
struct WelcomeScreen: View {
    let account: NativeAccount
    @State private var browser = NativeAuthBrowser()
    @State private var online = true
    /// Since when the button shows its loader.
    @State private var since: Date?

    var body: some View {
        ZStack {
            ZerosColor.canvas
            ZerosMark()
        }
        .ignoresSafeArea()
        .overlay {
            VStack(spacing: 1) {
                Spacer(minLength: 0)
                action
                if account.phase == .retry {
                    Button("Sign out") { Task { await account.logout(.current) } }
                        .buttonStyle(.plain).font(.footnote).foregroundStyle(ZerosColor.secondary)
                        .frame(minWidth: 88, minHeight: 44).contentShape(.rect)
                } else {
                    PolicyLinks()
                }
            }
            .padding(.horizontal, 24)
            // The board's 36 points under the words, which stand in the middle of their 44.
            .padding(.bottom, 23)
            .ignoresSafeArea(.container, edges: .bottom)
            .disabled(account.working)
        }
        .overlay(alignment: .top) { TopNotice(words: notice) }
        .background(AuthPresentationAnchor(browser: browser).accessibilityHidden(true))
        .task { for await path in networkPathUpdates() { online = path } }
        .onChange(of: account.signingIn, initial: true) { _, busy in since = busy ? Date() : nil }
    }

    @ViewBuilder private var action: some View {
        switch account.phase {
        case .retry:
            Button("Try again") { Task { await account.restore() } }.buttonStyle(AccessButton(busy: account.working))
        case .unavailable, .serverDisabled: EmptyView()
        default:
            Button { Task { await account.login(using: browser) } } label: {
                if let since {
                    HStack(spacing: 10) {
                        RunStream(phase: 0, since: since)
                        Text("Signing in…")
                    }
                } else {
                    Text("Continue")
                }
            }
            .buttonStyle(AccessButton(busy: since != nil))
            .accessibilityIdentifier("continue")
        }
    }

    /// One thing at a time: what the last action came to, then why this screen shows.
    private var notice: LocalizedStringResource? {
        switch account.phase {
        case .unavailable: return "Sign-in isn't available in this build"
        case .serverDisabled: return "Sign-in isn't available yet"
        default: break
        }
        if let notice = account.notice { return notice }
        if account.signingIn { return nil }
        if !online { return "Offline" }
        if account.phase == .retry { return "Couldn’t check your account" }
        return account.endedElsewhere ? "Signed out from another device" : nil
    }
}

/// The one light button of the first screen, grey while it works.
private struct AccessButton: ButtonStyle {
    let busy: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(busy ? ZerosColor.secondary : ZerosColor.canvas)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(busy ? ZerosColor.ink.opacity(0.107) : ZerosColor.ink, in: .capsule)
            .opacity(configuration.isPressed ? 0.8 : 1)
            .contentShape(.capsule)
    }
}

/// "Terms · Privacy" as one quiet line, each word still a full-size target.
private struct PolicyLinks: View {
    var body: some View {
        HStack(spacing: Self.dot) {
            link("Terms", "https://zeros.build/terms") {
                // A drawn dot: the few pixels of a written one fail the contrast audit in any color. Part of the first
                // link, since iOS 27's audit takes a hidden one that stands alone for an element without a name.
                Circle().fill(ZerosColor.quiet).frame(width: Self.dot, height: Self.dot).offset(x: Self.dot)
            }
            link("Privacy", "https://zeros.build/privacy") { EmptyView() }
        }
        .font(.footnote)
    }

    private static let dot: CGFloat = 2.5

    private func link(_ title: LocalizedStringKey, _ address: String, @ViewBuilder after: () -> some View) -> some View {
        Link(destination: URL(string: address)!) {
            Text(title)
                .foregroundStyle(ZerosColor.quiet)
                .padding(.horizontal, 4)
                .frame(minWidth: 44, minHeight: 44)
                .overlay(alignment: .trailing, content: after)
                .contentShape(.rect)
        }
    }
}

/// The mark alone, while the app opens what comes next.
struct MarkScreen: View {
    var body: some View {
        ZStack {
            ZerosColor.canvas
            ZerosMark()
        }
        .ignoresSafeArea()
    }
}

/// A screen that says why there is no Home: one line and one button, with the account's avatar in the corner as on Home.
/// Its menu holds the organizations you can go to and Settings, and there Sign out.
struct AccountScreen: View {
    let session: SessionStore
    let line: LocalizedStringKey
    let button: LocalizedStringKey
    var busy = false
    /// What the button came to.
    var notice: LocalizedStringResource?
    /// What the button does; without it, it opens the avatar's menu.
    var action: (() -> Void)?
    @State private var avatar = CGRect.zero
    @State private var menu: CGRect?
    @State private var settingsOpen = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        NavigationStack {
            QuietScreen(line: line, button: button, busy: busy) { if let action { action() } else { menu = avatar } }
                .background(ZerosColor.canvas)
                .safeAreaInset(edge: .top, spacing: 0) { TopNotice(words: notice) }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        AccountButton(name: session.accountName, open: menu != nil, place: { avatar = $0 }) { menu = avatar }
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
                .navigationDestination(isPresented: $settingsOpen) { SettingsView(session: session) }
        }
        .accessibilityHidden(menu != nil)
        .overlay {
            ZStack {
                if let menu {
                    OrganizationMenu(session: session, button: menu, close: { self.menu = nil }) { settingsOpen = true }
                        .transition(MenuTransition(button: menu, still: reduceMotion))
                }
            }
            .animation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.3, bounce: 0.12), value: menu)
        }
    }
}

/// One small notice under the top of the screen, as Home's. VoiceOver says a new one.
private struct TopNotice: View {
    let words: LocalizedStringResource?

    var body: some View {
        ZStack {
            if let words {
                NoticePill(words: String(localized: words)).padding(.top, 4).padding(.horizontal, 24)
                    .accessibilityIdentifier("access-notice")
            }
        }
        .onChange(of: words) { _, words in
            if let words { AccessibilityNotification.Announcement(String(localized: words)).post() }
        }
    }
}
