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
    private let surface: Surface

    init() {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-design-gallery") {
            surface = .gallery
            return
        }
        #endif
        surface = .account(.configured())
    }

    var body: some Scene {
        WindowGroup {
            switch surface {
            case .account(let dependencies): SessionRoot(session: dependencies.session)
            #if DEBUG
            case .gallery: DesignGallery()
            #endif
            }
        }
    }
}

private struct SessionRoot: View {
    let session: SessionStore
    @State private var link: WorkspaceLink?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if let account = session.native, case .upgradeRequired(let version) = account.phase {
                UpgradeRequiredView(account: account, minimum: version)
            } else if let account = session.native, account.phase == .restoring {
                // The saved sign-in is being checked: the icon for a moment, then Home or Welcome.
                OpeningScreen().task { await account.restore() }
            } else if let account = session.native, account.phase != .signedIn {
                SignInScreen(account: account)
            } else if let scope = session.scope {
                WorkspaceShell(session: session, link: $link, scope: scope)
                    .environment(scope.icons)
                    .id(scope.generation)
            } else if let name = session.removed {
                AccessAccountFrame(session: session) { AccessRemovedScreen(session: session, name: name) }
            } else if session.identity.value != nil && session.organizations.isEmpty {
                AccessAccountFrame(session: session) {
                    AccessScreen(mark: .badge("lucide-building-2"), title: String(localized: "No organization yet"),
                                 line: "Create one in Zeros on your Mac.") {
                        // Only checking again: the quiet glass button, as on the board.
                        AccessButton(title: "Check again", prominent: false) { Task { await session.checkAgain() } }
                            .disabled(session.identity.loading)
                        if let native = session.native { AccessSignOut(account: native) }
                    }
                }
            } else if session.identity.failed {
                AccessScreen(mark: .badge("lucide-circle-alert"), title: String(localized: "Couldn’t load account")) {
                    AccessButton(title: "Try again") { Task { await session.open() } }
                    if let native = session.native { AccessSignOut(account: native) }
                }
            } else if let account = session.native, session.identity.value == nil, !session.identity.loading {
                // Signed in, but nothing has started reading the account yet.
                NativeAccountView(account: account)
            } else {
                // Signed in, and the account's organizations are on their way.
                OpeningScreen()
            }
        }
        .onOpenURL { link = WorkspaceLink(url: $0, scheme: Bundle.main.bundleIdentifier) }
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
        .task(id: link) {
            await session.open()
            guard !Task.isCancelled, let link else { return }
            guard session.organizations.contains(where: { $0.id == link.organizationID }) else {
                self.link = nil
                return
            }
            session.select(link.organizationID)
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
