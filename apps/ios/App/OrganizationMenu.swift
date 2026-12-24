import SwiftUI

/// The avatar's menu, as on the board: the organizations with a check on the one you are in, then Settings.
struct OrganizationMenu: View {
    private enum Page { case organizations }
    let session: SessionStore
    let current: String
    let button: CGRect
    let home: HomeState
    @State private var path: [MenuCard<Page>] = []

    var body: some View {
        CardMenu(root: .organizations, path: $path, button: button, edge: .leading, width: 250,
                 close: { home.menu = nil }) { _ in
            Group {
                MenuNote(text: "Organization")
                ForEach(session.organizations, id: \.id) { organization in
                    MenuRow(title: Text(verbatim: organization.name), lead: .disc(organization.name),
                            checked: organization.id == current) { _ in
                        home.menu = nil
                        if organization.id != current { session.select(organization.id) }
                    }
                }
                MenuDivider()
                MenuRow(title: Text("Settings"), lead: .icon("lucide-settings")) { _ in
                    home.menu = nil
                    home.settingsOpen = true
                }
                #if DEBUG
                if session.native != nil {
                    MenuRow(title: Text("Request counts"), lead: .icon("lucide-circle-dot")) { _ in
                        home.menu = nil
                        home.requestCounts = true
                    }
                }
                #endif
            }
            .menuChecks(true)
        }
    }
}
