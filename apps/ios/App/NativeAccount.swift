import SwiftUI
import ZerosCore

@MainActor @Observable
final class NativeAccount {
    enum Phase: Equatable {
        case unavailable, serverDisabled, restoring, retry, signedOut, signedIn, upgradeRequired(String?)
        /// Signed in to an account that waits for its deletion: it can be restored, and nothing else.
        case deletionScheduled(AccountDeletion)
    }
    private(set) var phase: Phase
    private(set) var working = false
    /// The sign-in page is done and the app signs in with what it brought back: the button says "Signing in…".
    private(set) var signingIn = false
    private(set) var notice: LocalizedStringResource?
    /// Who is signed in; in a version the server refuses, whose saved copy it shows.
    private(set) var identity: CloudMeResponse?
    var deletion: AccountDeletion? {
        if case .deletionScheduled(let deletion) = phase { return deletion }
        return nil
    }
    /// How and when this iPhone signed in, for the Account screen.
    private(set) var signIn: AuthSignIn?
    /// The session ended without a sign-out here: sign out everywhere, a password change or an admin. The first screen
    /// says so until you sign in again.
    private(set) var endedElsewhere = false
    /// A sign-out started here is under way, so the end it brings is not news from elsewhere.
    @ObservationIgnored private var leaving = false
    /// Signed in from this iPhone's saved copy: the server couldn't be reached at launch, so the app opened on what it
    /// saved (Access board, Opening the app) and the sign-in is checked as soon as the server answers.
    private(set) var unverified = false
    @ObservationIgnored private var verifying: Task<Void, Never>?
    @ObservationIgnored private var pathWatch: Task<Void, Never>?
    @ObservationIgnored private var onGap: (@Sendable () async -> Void)?
    @ObservationIgnored private var onHint: (@Sendable (WorkspaceHint) async -> Void)?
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
        stopVerifying()
        unverified = false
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
        if phase != .signedIn {
            unverified = false
            stopVerifying()
        }
    }

    private func stopEvents() {
        stream?.stop()
        backgroundClose?.cancel()
        eventTask?.cancel()
        eventTask = nil
    }

    func visibility(_ scene: ScenePhase, onGap: @escaping @Sendable () async -> Void,
                    onHint: @escaping @Sendable (WorkspaceHint) async -> Void) {
        guard phase == .signedIn, auth != nil else { stopEvents(); return }
        self.onGap = onGap
        self.onHint = onHint
        if scene == .background {
            active = false
            // The account socket closes at once; only the security stream keeps its short grace.
            stream?.visible(false)
            backgroundClose?.cancel()
            backgroundClose = Task {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                stopEvents()
            }
            // A saved sign-in is checked again when the app comes back.
            stopVerifying()
        } else if scene == .active {
            active = true
            backgroundClose?.cancel()
            stream?.visible(true)
            if unverified { startVerifying() } else { startEvents() }
        }
    }

    /// The security stream, which needs a checked sign-in.
    private func startEvents() {
        guard phase == .signedIn, !unverified, active, let auth, let onGap, let onHint, eventTask == nil else { return }
        eventTask = Task {
            await auth.monitorForeground(onFailure: { [weak self] error in await self?.stop(error) },
                                         onGap: onGap, onHint: onHint, onOffer: { [weak self] url in await self?.stream?.offer(url) },
                                         canConnect: { [weak self] in await self?.active == true })
            if !Task.isCancelled { eventTask = nil }
        }
    }

    /// Checks the saved sign-in until the server answers: now, then less often, at once when the connection comes
    /// back, and again each time the app returns to the foreground.
    private func startVerifying() {
        verifying?.cancel()
        guard unverified, let auth else { return }
        verifying = Task { [weak self] in
            var wait = 2.0
            while !Task.isCancelled {
                guard let self, self.unverified else { return }
                if await self.verify(auth) { return }
                do { try await Task.sleep(for: .seconds(wait)) } catch { return }
                wait = min(wait * 2, 60)
            }
        }
        guard pathWatch == nil else { return }
        pathWatch = Task { [weak self] in
            for await online in networkPathUpdates() where online {
                guard let self, self.unverified else { return }
                guard self.active else { continue }
                _ = await self.verify(auth)
            }
        }
    }

    private func stopVerifying() {
        verifying?.cancel()
        verifying = nil
        pathWatch?.cancel()
        pathWatch = nil
    }

    /// A read's refresh checked the saved sign-in before the check here came round.
    private func checkedElsewhere() async {
        guard unverified, let auth else { return }
        _ = await verify(auth)
    }

    /// One check of the saved sign-in. True once the server settled it, either way.
    private func verify(_ auth: AuthSession) async -> Bool {
        do {
            let me = try await auth.verify()
            guard unverified, phase == .signedIn else { return true }
            identity = me
            signIn = await auth.signIn()
            unverified = false
            stopVerifying()
            startEvents()
            return true
        } catch AuthFailure.upgradeRequired(let minimum) {
            stop(.upgradeRequired(minimum))
            return true
        } catch AuthFailure.clientDisabled {
            stop(.clientDisabled)
            return true
        } catch {
            // A sign-out from here is under way: it ends the saved copy itself, and should it fail the check goes on.
            if Self.unreachable(error) || leaving { return false }
            guard unverified else { return true }
            // A refusal already signed this iPhone out and erased the saved copy (Access board, Signed out). Anything
            // else asks to check the account again, as at launch.
            unverified = false
            stopVerifying()
            if phase != .signedOut {
                identity = nil
                signIn = nil
                phase = .retry
            }
            return true
        }
    }

    /// The server couldn't be reached, or answered only for now: nothing proved the sign-in ended.
    nonisolated static func unreachable(_ error: any Error) -> Bool {
        switch error {
        case AuthFailure.unavailable: true
        case let error as URLError: error.code != .cancelled
        case let error as AuthHTTPError: error.isTransient
        default: false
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
            identity = await auth.outdatedOwner()
            phase = .upgradeRequired(minimum)
        } catch AuthFailure.clientDisabled {
            phase = .serverDisabled
        } catch AuthFailure.deletionScheduled(let deletion) {
            phase = .deletionScheduled(deletion)
        } catch {
            guard phase != .signedOut else { return }
            // Offline at launch (Access board, Opening the app): Home opens on the saved copy, and the sign-in is
            // checked once the server answers.
            if Self.unreachable(error), let saved = await auth.restoreSaved(), phase == .restoring || phase == .retry {
                // A read that reaches the server checks the sign-in too: the check here settles at once, not at its
                // next try.
                await auth.whenChecked { [weak self] in Task { @MainActor in await self?.checkedElsewhere() } }
                guard phase == .restoring || phase == .retry else { return }
                identity = saved
                signIn = await auth.signIn()
                unverified = true
                phase = .signedIn
                startVerifying()
            } else {
                phase = .retry
            }
        }
    }

    func login(using browser: NativeAuthBrowser) async {
        guard let auth, !working, phase == .signedOut else { return }
        working = true
        notice = nil
        defer { working = false }
        do { try await signIn(auth, using: browser) } catch {
            await auth.cancel()
            settle(error, notice: "Sign-in didn’t finish")
        }
    }

    /// Keeps the account that waits for its deletion, and opens it.
    func restoreAccount(using browser: NativeAuthBrowser) async {
        guard let auth, !working, let deletion else { return }
        working = true
        notice = nil
        defer { working = false }
        do {
            do { try await opened(auth.restoreAccount(), auth) }
            catch let error as AuthHTTPError where error.code == "reauthentication_required" {
                // The server wants to see a new sign-in for this, which finds the account still waiting.
                do { try await signIn(auth, using: browser, fresh: true) }
                catch AuthFailure.deletionScheduled(let found) where found == deletion {
                    try await opened(auth.restoreAccount(), auth)
                }
            }
        } catch AuthFailure.binding, AuthFailure.invalidGrant, AuthFailure.signedOut {
            // The session is gone, so there is nothing to restore the account with until you sign in again.
            await auth.leaveAccount()
            phase = .signedOut
            notice = "Sign-in didn’t finish"
        } catch {
            await auth.cancel()
            settle(error, notice: "Couldn’t restore your account")
        }
    }

    private func signIn(_ auth: AuthSession, using browser: NativeAuthBrowser, fresh: Bool = false) async throws {
        guard let config else { return }
        let url = try await auth.begin(fresh: fresh)
        let callback: URL
        #if DEBUG
        if let scriptedBrowser { callback = try scriptedBrowser(url) }
        else { callback = try await browser.open(url, config: config) }
        #else
        callback = try await browser.open(url, config: config)
        #endif
        signingIn = true
        defer { signingIn = false }
        try await opened(auth.complete(callback), auth)
    }

    private func opened(_ me: CloudMeResponse, _ auth: AuthSession) async {
        identity = me
        signIn = await auth.signIn()
        endedElsewhere = false
        phase = .signedIn
    }

    /// What a sign-in that failed leaves on show. Closing its page says nothing.
    private func settle(_ error: any Error, notice words: LocalizedStringResource) {
        switch error {
        case is CancellationError: break
        case AuthFailure.clientDisabled: phase = .serverDisabled
        case AuthFailure.upgradeRequired(let minimum): phase = .upgradeRequired(minimum)
        case AuthFailure.deletionScheduled(let deletion): phase = .deletionScheduled(deletion)
        default: notice = words
        }
    }

    func logout(_ scope: AuthScope) async {
        guard let auth, !working else { return }
        if deletion != nil {
            // Nothing of this account is on this iPhone, and the server lets its session do nothing else.
            notice = nil
            endedElsewhere = false
            phase = .signedOut
            await auth.leaveAccount()
            return
        }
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
            case (.refused, .all): notice = "Couldn’t sign out your other devices"
            default: notice = nil
            }
        } catch { notice = "Couldn’t sign out" }
    }

    func revokeOthers() async {
        guard let auth, !working else { return }
        working = true
        defer { working = false }
        do { try await auth.revokeOthers(); notice = "Other sessions signed out" }
        catch AuthFailure.upgradeRequired(let minimum) { stop(.upgradeRequired(minimum)) }
        catch AuthFailure.clientDisabled { stop(.clientDisabled) }
        // A session that ended meanwhile is on the Signed out screen, which says why; this one didn't fail.
        catch { if phase != .signedOut { notice = "Couldn’t sign out other sessions" } }
    }
}
