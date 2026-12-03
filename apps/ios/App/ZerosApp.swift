import SwiftUI
import ZerosCore

@main
struct ZerosApp: App {
    private let dependencies: AppDependencies
    init() { dependencies = .configured() }

    var body: some Scene {
        WindowGroup { SessionRoot(session: dependencies.session) }
    }
}

private struct SessionRoot: View {
    let session: SessionStore
    @State private var link: WorkspaceLink?

    var body: some View {
        Group {
            if let account = session.native {
                NativeAccountView(account: account)
            } else if let scope = session.scope {
                WorkspaceShell(session: session, link: $link, scope: scope)
                    .id(scope.generation)
            } else if session.identity.failed {
                ContentUnavailableView {
                    Label("Couldn’t load account", systemImage: "person.crop.circle")
                } actions: {
                    Button("Try again") { Task { await session.open() } }
                }
            } else if session.identity.value != nil {
                ContentUnavailableView("No organizations", systemImage: "building.2")
            } else {
                ProgressView("Loading account")
            }
        }
        .onOpenURL { link = WorkspaceLink(url: $0, scheme: Bundle.main.bundleIdentifier) }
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
}

#if DEBUG
#Preview {
    SessionRoot(session: AppDependencies.fixture().session)
}
#endif
