import SwiftUI
import ZerosCore

@MainActor @Observable
final class NativeAccount {
    enum Phase: Equatable { case unavailable, serverDisabled, restoring, retry, signedOut, signedIn, upgradeRequired(String?) }
    private(set) var phase: Phase
    private(set) var working = false
    private(set) var notice: LocalizedStringResource?
    private(set) var identity: CloudMeResponse?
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
        notice = nil
        defer { working = false }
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
            phase = .signedIn
        } catch {
            await auth.cancel()
            switch error {
            case is CancellationError: break
            case AuthFailure.clientDisabled: phase = .serverDisabled
            case AuthFailure.upgradeRequired(let minimum): phase = .upgradeRequired(minimum)
            case AuthFailure.providerDenied: notice = "Sign-in was cancelled or refused"
            case AuthFailure.missingCallback: notice = "Sign-in isn't available yet"
            case AuthFailure.timeout: notice = "Sign-in timed out. Try again."
            default: notice = "Couldn’t sign in. Try again."
            }
        }
    }

    func logout(_ scope: AuthScope) async {
        guard let auth, !working else { return }
        working = true
        defer { working = false }
        do {
            notice = try await auth.signOut(scope) ? nil : "Signed out here. The server session may still be active."
        } catch { notice = "Couldn’t finish sign-out. Try again." }
    }

    func revokeOthers() async {
        guard let auth, !working else { return }
        working = true
        defer { working = false }
        do { try await auth.revokeOthers(); notice = "Other sessions signed out." }
        catch AuthFailure.upgradeRequired(let minimum) { stop(.upgradeRequired(minimum)) }
        catch AuthFailure.clientDisabled { stop(.clientDisabled) }
        catch { notice = "Couldn’t sign out other sessions." }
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

/// The first screen: the app's name, one line on what it is, and one way in.
struct SignInScreen: View {
    let account: NativeAccount
    @State private var browser = NativeAuthBrowser()

    var body: some View {
        VStack(spacing: 12) {
            Spacer()
            Text(AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "")?.displayName ?? "Zeros")
                .font(.largeTitle.weight(.bold))
            Text("Your agents, on your phone.")
                .font(.title3)
            Spacer()
            VStack(spacing: 12) {
                switch account.phase {
                case .unavailable:
                    Text("Sign-in isn't available in this build")
                case .serverDisabled:
                    Text("Sign-in isn't available yet")
                case .restoring, .signedIn, .upgradeRequired:
                    ProgressView()
                case .retry:
                    Text("Couldn’t check your account.")
                    Button { Task { await account.restore() } } label: {
                        Text("Try again").foregroundStyle(.black).frame(maxWidth: .infinity)
                    }
                        .buttonStyle(.glassProminent)
                        .controlSize(.large)
                    Button("Sign out") { Task { await account.logout(.current) } }
                case .signedOut:
                    Button { Task { await account.login(using: browser) } } label: {
                        Text(account.working ? "Signing in…" : "Continue")
                            .foregroundStyle(.black)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.large)
                    .accessibilityIdentifier("continue")
                }
                if let notice = account.notice { Text(notice).font(.subheadline) }
                HStack(spacing: 0) {
                    Link(destination: URL(string: "https://zeros.build/terms")!) {
                        Text("Terms").padding(.horizontal, 8).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    }
                    Text(verbatim: "·").accessibilityHidden(true)
                    Link(destination: URL(string: "https://zeros.build/privacy")!) {
                        Text("Privacy").padding(.horizontal, 8).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                    }
                }
                .font(.footnote)
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
            .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity)
        .disabled(account.working)
        .tint(Color(uiColor: .label))
        .background(AuthPresentationAnchor(browser: browser).accessibilityHidden(true))
        .task { await account.restore() }
    }
}

struct UpgradeRequiredView: View {
    let account: NativeAccount
    let minimum: String?

    var body: some View {
        ContentUnavailableView {
            Label("Update required", systemImage: "arrow.down.app")
        } description: {
            if let minimum { Text("Update to version \(minimum) or later to continue.") }
            else { Text("Update Zeros to continue.") }
            if let notice = account.notice { Text(notice) }
        } actions: {
            if account.config?.channel == .alpha {
                Link("Open TestFlight", destination: URL(string: "itms-beta://")!)
            } else {
                Link("Open App Store", destination: URL(string: "itms-apps://apps.apple.com/account/updates")!)
            }
            Button("Sign out") { Task { await account.logout(.current) } }
                .disabled(account.working)
        }
    }
}
