import SwiftUI
import ZerosCore

@main
struct ZerosApp: App {
    private enum Surface {
        case account(AppDependencies)
        #if DEBUG
        case gallery
        #endif
    }
    @UIApplicationDelegateAdaptor(ShortcutDelegate.self) private var delegate
    private let surface: Surface

    init() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-design-gallery") || SessionAsksLab.name != nil
            || ComposerLab.name != nil {
            surface = .gallery
            return
        }
        #endif
        let dependencies = AppDependencies.configured()
        ShortcutDelegate.session = dependencies.session
        surface = .account(dependencies)
    }

    var body: some Scene {
        WindowGroup {
            switch surface {
            case .account(let dependencies): SessionRoot(session: dependencies.session)
            #if DEBUG
            case .gallery:
                if SessionAsksLab.name != nil { SessionAsksLab() } else if ComposerLab.name != nil { ComposerLab() } else { DesignGallery() }
            #endif
            }
        }
    }
}

private struct SessionRoot: View {
    /// The app's first second: the start plays over what the app opens on, then leaves it.
    private enum Start { case playing, leaving, over }

    let session: SessionStore
    @State private var start = StartScreen.plays ? Start.playing : .over
    /// The popup that asks for the update. It has no way past it, so it comes back after its button.
    @State private var askingForUpdate = false
    @State private var browser = NativeAuthBrowser()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let place = session.place
        ZStack {
            // Never scaled: until a scaled Home is full size, iOS lays it out as if it had no safe area, and it jumps.
            screen(place)
                .accessibilityHidden(start == .playing)
            if start != .over {
                StartScreen(ready: { session.place != .opening }) {
                    start = .leaving
                    Task {
                        try? await Task.sleep(for: .milliseconds(200))
                        start = .over
                    }
                }
                // Faded as one picture: apart, its ground would dim the mark that stays below.
                .compositingGroup()
                .opacity(start == .playing ? 1 : 0)
                .animation(.easeOut(duration: 0.18), value: start)
                .allowsHitTesting(start == .playing)
            }
        }
        .task { await session.native?.restore() }
        .task(id: place == .outdated && start == .over && !askingForUpdate) {
            guard place == .outdated, start == .over, !askingForUpdate else { return }
            // Whatever stood over Home goes first.
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            askingForUpdate = true
        }
        .background { updatePopup }
        .onOpenURL { url in
            if let destination = AppDestination(url, bundle: Bundle.main.bundleIdentifier) {
                session.entries.receive(destination, in: session)
            }
        }
        .onChange(of: SessionShortcut.menu(in: session), initial: true) { _, items in
            UIApplication.shared.shortcutItems = items.map(\.item)
        }
        .onChange(of: place, initial: true) { session.entries.prepare(in: session) }
        .task(id: session.native?.phase) { if session.native != nil { await session.open() } }
        .onChange(of: scenePhase, initial: true) { _, _ in updateEvents() }
        .onChange(of: session.native?.phase) { _, _ in updateEvents() }
        .onChange(of: session.native?.unverified) { was, now in
            // The saved sign-in this launch opened on was just checked: what showed only the saved copy reads again.
            if was == true, now == false, session.native?.phase == .signedIn {
                let checked = session.native?.identity
                Task { await session.verified(checked) }
            }
        }
        .task { if session.native == nil { await session.open() } }
    }

    @Environment(\.openURL) private var openURL
    private static let testFlight = URL(string: "itms-beta://")!
    private static let store = URL(string: "itms-apps://apps.apple.com/account/updates")!

    /// Apple's popup, its button light as on the board. On a view of its own, so its tint reaches nothing else.
    private var updatePopup: some View {
        Color.clear
            .alert("Update Zeros", isPresented: $askingForUpdate) {
                Button("Update") { openURL(session.native?.config?.channel == .production ? Self.store : Self.testFlight) }
                    .keyboardShortcut(.defaultAction)
            } message: {
                Text("This version no longer works.")
            }
            // The tint makes the button's words dark, UIKit's makes the button light. Each alone can't be read.
            .tint(ZerosColor.ink)
            .onAppear {
                UIView.appearance(whenContainedInInstancesOf: [UIAlertController.self]).tintColor = UIColor(ZerosColor.ink)
            }
    }

    @ViewBuilder private func screen(_ place: SessionStore.Place) -> some View {
        switch place {
        case .home, .outdated:
            if let scope = session.scope {
                WorkspaceShell(session: session, scope: scope)
                    .environment(scope.icons)
                    // Made again when this version stops working: the popup stands over Home, and over nothing else.
                    .id([scope.generation.uuidString, String(place == .outdated)])
            } else {
                MarkScreen()
            }
        case .welcome:
            if let account = session.native { WelcomeScreen(account: account) }
        case .opening:
            #if DEBUG
            if let account = session.native, account.phase == .signedIn, account.live == nil {
                ScriptedAccountView(account: account)
            } else {
                MarkScreen()
            }
            #else
            MarkScreen()
            #endif
        case .removed(let name):
            let line: LocalizedStringKey = name.isEmpty ? "No access to this organization" : "No access to \(name)"
            if session.organizations.isEmpty {
                AccountScreen(session: session, line: line, button: "Check again", busy: session.identity.loading) {
                    Task { await session.checkAgain() }
                }
            } else {
                AccountScreen(session: session, line: line, button: "Switch organization")
            }
        case .noOrganization:
            AccountScreen(session: session, line: "No organization yet", button: "Check again", busy: session.identity.loading) {
                Task { await session.checkAgain() }
            }
        case .failed:
            AccountScreen(session: session, line: "Couldn’t load account", button: "Try again") {
                Task { await session.open() }
            }
        case .deletion(let deletion):
            let day = deletion.date.formatted(.dateTime.day().month(.wide))
            AccountScreen(session: session, line: "Your account will be\ndeleted on \(day)", button: "Restore account",
                          busy: session.native?.working == true, notice: session.native?.notice) {
                Task { await session.native?.restoreAccount(using: browser) }
            }
            .background(AuthPresentationAnchor(browser: browser).accessibilityHidden(true))
        }
    }

    private func updateEvents() {
        session.native?.visibility(scenePhase, onGap: { await session.scope?.workspaces.load() },
                                   onHint: { await session.scope?.workspaces.hinted($0) })
    }
}

#if DEBUG
#Preview {
    SessionRoot(session: AppDependencies.fixture().session)
}
#endif
