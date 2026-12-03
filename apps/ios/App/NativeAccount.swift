import SwiftUI
import ZerosCore

@MainActor @Observable
final class NativeAccount {
    enum Phase { case unavailable, serverDisabled, restoring, retry, signedOut, signedIn }
    private(set) var phase: Phase
    private(set) var working = false
    private(set) var notice: LocalizedStringResource?
    private(set) var identity: CloudMeResponse?
    private var auth: AuthSession?
    let config: NativeAuthConfig?
    #if DEBUG
    var scriptedBrowser: ((URL) throws -> URL)?
    #endif

    init(config: NativeAuthConfig?, make: (@escaping @Sendable () async -> Void) -> AuthSession?) {
        self.config = config
        phase = config == nil ? .unavailable : .restoring
        auth = make { [weak self] in await self?.clear() }
    }

    private func clear() {
        identity = nil
        phase = .signedOut
    }

    func monitorForeground() async {
        await auth?.monitorForeground()
    }

    func restore() async {
        guard let auth, phase == .restoring || phase == .retry, !working else { return }
        working = true
        defer { working = false }
        do {
            identity = try await auth.restore()
            phase = identity == nil ? .signedOut : .signedIn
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
        catch { notice = "Couldn’t sign out other sessions." }
    }
}

struct NativeAccountView: View {
    let account: NativeAccount
    @Environment(\.scenePhase) private var scenePhase
    @State private var browser = NativeAuthBrowser()
    @State private var confirmAll = false

    var body: some View {
        NavigationStack {
            Form {
                switch account.phase {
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
        .task(id: scenePhase == .active && account.phase == .signedIn) {
            if scenePhase == .active && account.phase == .signedIn { await account.monitorForeground() }
        }
    }
}
