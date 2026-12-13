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
            } else if let account = session.native, account.phase != .signedIn {
                SignInScreen(account: account)
            } else if let scope = session.scope {
                WorkspaceShell(session: session, link: $link, scope: scope)
                    .id(scope.generation)
            } else if session.identity.value != nil && session.organizations.isEmpty {
                ContentUnavailableView {
                    Label("No organization yet", systemImage: "building.2")
                } description: {
                    Text("Create one in Zeros on your Mac.")
                } actions: {
                    Button("Check again") { Task { await session.checkAgain() } }
                        .buttonStyle(.glass)
                        .disabled(session.identity.loading)
                    if let native = session.native {
                        Button("Sign out") { Task { await native.logout(.current) } }.disabled(native.working)
                    }
                }
            } else if session.identity.failed {
                ContentUnavailableView {
                    Label("Couldn’t load account", systemImage: "person.crop.circle")
                } actions: {
                    Button("Try again") { Task { await session.open() } }
                    if let native = session.native {
                        Button("Sign out") { Task { await native.logout(.current) } }.disabled(native.working)
                    }
                }
            } else if let account = session.native, session.identity.value == nil, !session.identity.loading {
                // Signed in, but nothing has started reading the account yet.
                NativeAccountView(account: account)
            } else {
                ProgressView("Loading account")
            }
        }
        .onOpenURL { link = WorkspaceLink(url: $0, scheme: Bundle.main.bundleIdentifier) }
        .task(id: session.native?.phase) { if session.native != nil { await session.open() } }
        .onChange(of: scenePhase, initial: true) { _, _ in updateEvents() }
        .onChange(of: session.native?.phase) { _, _ in updateEvents() }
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
        session.native?.visibility(scenePhase) { await session.scope?.workspaces.load() }
    }
}

#if DEBUG
#Preview {
    SessionRoot(session: AppDependencies.fixture().session)
}
#endif
