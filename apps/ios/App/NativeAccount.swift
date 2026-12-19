import SwiftUI
import ZerosCore

@MainActor @Observable
final class NativeAccount {
    enum Phase: Equatable { case unavailable, serverDisabled, restoring, retry, signedOut, signedIn, upgradeRequired(String?) }
    private(set) var phase: Phase
    private(set) var working = false
    /// A sign-in is under way: its button says "Signing in…". Other account work only disables it.
    private(set) var signingIn = false
    private(set) var notice: LocalizedStringResource?
    private(set) var identity: CloudMeResponse?
    /// How and when this iPhone signed in, for the Account screen.
    private(set) var signIn: AuthSignIn?
    /// The session ended without a sign-out here: sign out everywhere, a password change or an admin. The Access
    /// board's Signed out screen says so until you sign in again.
    private(set) var endedElsewhere = false
    /// A sign-out started here is under way, so the end it brings is not news from elsewhere.
    @ObservationIgnored private var leaving = false
    private(set) var auth: AuthSession?
    private(set) var live: LiveTransport?
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var backgroundClose: Task<Void, Never>?
    @ObservationIgnored private(set) var stream: AccountStreamConnection?
    /// Where account-stream notices go: the organization on screen.
    @ObservationIgnored var streamEffects: (@MainActor (AccountStreamEffect) -> Void)?
    private var active = false
    let config: NativeAuthConfig?
    #if DEBUG
    var scriptedBrowser: ((URL) throws -> URL)?
    #endif

    init(config: NativeAuthConfig?, liveReads: Bool = false, make: (@escaping @Sendable () async -> Void) -> AuthSession?) {
        self.config = config
        phase = config == nil ? .unavailable : .restoring
        auth = make { [weak self] in await self?.clear() }
        if liveReads, let config, let auth {
            live = LiveTransport(config: config, auth: auth) { [weak self] failure in await self?.stop(failure) }
            stream = AccountStreamConnection(auth: auth, config: config) { [weak self] effect in self?.streamEffects?(effect) }
        }
    }

    private func clear() {
        stopEvents()
        identity = nil
        signIn = nil
        endedElsewhere = !leaving
        // What an earlier action said no longer applies to a session that ended elsewhere.
        if !leaving { notice = nil }
        phase = .signedOut
    }

    func stop(_ failure: AuthFailure) {
        switch failure {
        case .upgradeRequired(let minimum): phase = .upgradeRequired(minimum)
        case .clientDisabled: phase = .serverDisabled
        default: break
        }
        stopEvents()
    }

    private func stopEvents() {
        stream?.stop()
        backgroundClose?.cancel()
        eventTask?.cancel()
        eventTask = nil
    }

    func visibility(_ scene: ScenePhase, onGap: @escaping @Sendable () async -> Void) {
        guard phase == .signedIn, let auth else { stopEvents(); return }
        if scene == .background {
            active = false
            // The account socket closes at once; only the security stream keeps its short grace.
            stream?.visible(false)
            backgroundClose?.cancel()
            backgroundClose = Task {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                stopEvents()
            }
        } else if scene == .active {
            active = true
            backgroundClose?.cancel()
            stream?.visible(true)
            guard eventTask == nil else { return }
            eventTask = Task {
                await auth.monitorForeground(onFailure: { [weak self] error in await self?.stop(error) },
                                             onGap: onGap, onOffer: { [weak self] url in await self?.stream?.offer(url) },
                                             canConnect: { [weak self] in await self?.active == true })
                if !Task.isCancelled { eventTask = nil }
            }
        }
    }

    func restore() async {
        guard let auth, phase == .restoring || phase == .retry, !working else { return }
        working = true
        defer { working = false }
        do {
            identity = try await auth.restore()
            signIn = await auth.signIn()
            phase = identity == nil ? .signedOut : .signedIn
        } catch AuthFailure.upgradeRequired(let minimum) {
            phase = .upgradeRequired(minimum)
        } catch AuthFailure.clientDisabled {
            phase = .serverDisabled
        } catch {
            if phase != .signedOut { phase = .retry }
        }
    }

    func login(using browser: NativeAuthBrowser) async {
        guard let auth, let config, !working, phase == .signedOut else { return }
        working = true
        signingIn = true
        notice = nil
        defer {
            working = false
            signingIn = false
        }
        do {
            let url = try await auth.begin()
            let callback: URL
            #if DEBUG
            if let scriptedBrowser { callback = try scriptedBrowser(url) }
            else { callback = try await browser.open(url, config: config) }
            #else
            callback = try await browser.open(url, config: config)
            #endif
            identity = try await auth.complete(callback)
            signIn = await auth.signIn()
            endedElsewhere = false
            phase = .signedIn
        } catch {
            await auth.cancel()
            switch error {
            case is CancellationError: break
            case AuthFailure.clientDisabled: phase = .serverDisabled
            case AuthFailure.upgradeRequired(let minimum): phase = .upgradeRequired(minimum)
            case AuthFailure.providerDenied: notice = "Sign-in didn’t finish. Try again."
            case AuthFailure.missingCallback: notice = "Sign-in isn't available yet"
            case AuthFailure.timeout: notice = "Sign-in timed out. Try again."
            default: notice = "Couldn’t sign in. Try again."
            }
        }
    }

    func logout(_ scope: AuthScope) async {
        guard let auth, !working else { return }
        working = true
        leaving = true
        defer {
            working = false
            leaving = false
        }
        do {
            // This iPhone ends up signed out even offline. A wider sign-out the server didn't hear is still owed: the
            // app sends it at each launch until the server answers, and Welcome says so (Settings board).
            let outcome = try await auth.signOutOutcome(scope)
            switch (outcome, scope) {
            case (.owed, .all): notice = "Other devices sign out when you’re online"
            case (.refused, .all): notice = "Couldn’t sign out your other devices."
            default: notice = nil
            }
        } catch { notice = "Couldn’t finish sign-out. Try again." }
    }

    func revokeOthers() async {
        guard let auth, !working else { return }
        working = true
        defer { working = false }
        do { try await auth.revokeOthers(); notice = "Other sessions signed out." }
        catch AuthFailure.upgradeRequired(let minimum) { stop(.upgradeRequired(minimum)) }
        catch AuthFailure.clientDisabled { stop(.clientDisabled) }
        // A session that ended meanwhile is on the Signed out screen, which says why; this one didn't fail.
        catch { if phase != .signedOut { notice = "Couldn’t sign out other sessions." } }
    }
}

struct NativeAccountView: View {
    let account: NativeAccount
    @State private var browser = NativeAuthBrowser()
    @State private var confirmAll = false

    var body: some View {
        NavigationStack {
            Form {
                switch account.phase {
                case .upgradeRequired: EmptyView()
                case .unavailable:
                    Text("Sign-in isn't available in this build")
                case .serverDisabled:
                    Text("Sign-in isn't available yet")
                case .restoring:
                    ProgressView("Checking account")
                case .retry:
                    Button("Couldn’t check account. Try again") { Task { await account.restore() } }
                    Button("Sign out") { Task { await account.logout(.current) } }
                case .signedOut:
                    Button("Sign in") { Task { await account.login(using: browser) } }
                case .signedIn:
                    if let me = account.identity { Text(me.user.email) }
                    Button("Sign out") { Task { await account.logout(.current) } }
                    Button("Sign out other sessions") { Task { await account.revokeOthers() } }
                    Button("Sign out everywhere", role: .destructive) { confirmAll = true }
                }
                if let notice = account.notice { Text(notice) }
            }
            .disabled(account.working)
            .tint(Color(uiColor: .label))
            .navigationTitle("Account")
            .confirmationDialog("Sign out everywhere?", isPresented: $confirmAll) {
                Button("Sign out everywhere", role: .destructive) { Task { await account.logout(.all) } }
            }
        }
        .background(AuthPresentationAnchor(browser: browser).accessibilityHidden(true))
        .task { await account.restore() }
    }
}

/// The first screen, as on the Access board: the app icon, its name, one line, and one way in.
struct SignInScreen: View {
    let account: NativeAccount
    @State private var browser = NativeAuthBrowser()
    @State private var online = true

    var body: some View {
        Group {
            if account.phase == .signedOut && account.endedElsewhere {
                // The session ended elsewhere, and this iPhone's saved chats went with it (Access board, Signed out).
                AccessScreen(mark: .badge("lucide-log-out"), title: String(localized: "Signed out"),
                             line: "This iPhone was signed out from another device.", toast: toast) {
                    AccessButton(title: account.signingIn ? "Signing in…" : "Sign in", identifier: "sign-in-again",
                                 busy: account.signingIn) {
                        Task { await account.login(using: browser) }
                    }
                }
            } else {
                welcome
            }
        }
        .disabled(account.working)
        .background(AuthPresentationAnchor(browser: browser).accessibilityHidden(true))
        // The saved sign-in is checked on the Opening screen before this one shows; Try again checks it once more.
        .task { for await path in networkPathUpdates() { online = path } }
    }

    private var welcome: some View {
        AccessScreen(
            mark: .app,
            title: AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "")?.displayName ?? "Zeros",
            line: "Your agents, on your phone.",
            toast: toast,
            footer: true
        ) {
            switch account.phase {
            case .unavailable:
                Text("Sign-in isn't available in this build").font(.subheadline).foregroundStyle(ZerosColor.secondary)
            case .serverDisabled:
                Text("Sign-in isn't available yet").font(.subheadline).foregroundStyle(ZerosColor.secondary)
            case .restoring, .signedIn, .upgradeRequired:
                ProgressView().frame(minHeight: 52)
            case .retry:
                Text("Couldn’t check your account.").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                AccessButton(title: "Try again") { Task { await account.restore() } }
                AccessSignOut(account: account)
            case .signedOut:
                AccessButton(title: account.signingIn ? "Signing in…" : "Continue", identifier: "continue", busy: account.signingIn) {
                    Task { await account.login(using: browser) }
                }
            }
        }
    }

    /// One notice above the button: why the last try didn't finish, or that there's no connection.
    private var toast: LocalizedStringResource? {
        if let notice = account.notice { return notice }
        return !online && account.phase == .signedOut ? "You’re offline" : nil
    }
}

/// The server refuses this version. It replaces the whole app, so nothing stale can send.
struct UpgradeRequiredView: View {
    let account: NativeAccount
    let minimum: String?

    var body: some View {
        AccessScreen(
            mark: .badge("lucide-circle-arrow-down"),
            title: String(localized: "Update required"),
            line: "This version can’t connect anymore.",
            detail: versionLine,
            toast: account.notice
        ) {
            if account.config?.channel == .alpha {
                AccessButton(title: "Open TestFlight") { openURL(URL(string: "itms-beta://")!) }
            } else {
                AccessButton(title: "Open App Store") { openURL(URL(string: "itms-apps://apps.apple.com/account/updates")!) }
            }
            AccessSignOut(account: account)
        }
    }

    @Environment(\.openURL) private var openURL

    /// "1.0 (1003) · needs 1.1": this build, and the version the server asks for when it says.
    private var versionLine: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let short = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        guard let minimum else { return "\(short) (\(build))" }
        return "\(short) (\(build)) · " + String(localized: "needs \(minimum)")
    }
}
