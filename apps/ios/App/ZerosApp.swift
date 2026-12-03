import SwiftUI
import ZerosCore

@main
struct ZerosApp: App {
    private let dependencies: AppDependencies
    init() { dependencies = .fixture() }

    var body: some Scene {
        WindowGroup { SessionRoot(session: dependencies.session) }
    }
}

private struct SessionRoot: View {
    let session: SessionStore

    var body: some View {
        Group {
            if let scope = session.scope {
                WorkspaceShell(session: session, scope: scope)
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
        .task { await session.open() }
    }
}

#Preview {
    SessionRoot(session: AppDependencies.fixture().session)
}
