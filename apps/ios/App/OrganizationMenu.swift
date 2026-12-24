import SwiftUI

/// The avatar in the bar's corner, as on Home. Its disc fills the button, so it brings its own shape in place of the
/// bar's glass.
struct AccountButton: View {
    /// Whose avatar it is.
    let name: String
    /// Its menu stands on it.
    let open: Bool
    let place: (CGRect) -> Void
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            AvatarDisc(name: name, side: 44, share: 0.34)
                .overlay { Circle().strokeBorder(ZerosColor.ink.opacity(0.14), lineWidth: 0.5) }
                .opacity(open ? 0 : 1)
                .modifier(WindowFrame(changed: place))
                // The bar sets an item 10 points in, where its glass would begin. The disc stands in the glass's place.
                .padding(.horizontal, -10)
        }
        .buttonStyle(.plain)
        // As on the Accessibility board: "Account and organization, Zeros".
        .accessibilityLabel("Account and organization")
        .accessibilityIdentifier("Organization")
    }
}

/// The avatar's menu, as on the board: the organizations with a check on the one you are in, then Settings.
struct OrganizationMenu: View {
    private enum Page { case organizations }
    let session: SessionStore
    var current: String?
    let button: CGRect
    let close: () -> Void
    let settings: () -> Void
    var requestCounts: (() -> Void)?
    @State private var path: [MenuCard<Page>] = []

    var body: some View {
        CardMenu(root: .organizations, path: $path, button: button, edge: .leading, width: 250,
                 close: close) { _ in
            Group {
                if !session.organizations.isEmpty {
                    MenuNote(text: "Organization")
                    ForEach(session.organizations, id: \.id) { organization in
                        MenuRow(title: Text(verbatim: organization.name), lead: .disc(organization.name),
                                checked: organization.id == current) { _ in
                            close()
                            if organization.id != current { session.select(organization.id) }
                        }
                    }
                    MenuDivider()
                }
                MenuRow(title: Text("Settings"), lead: .icon("lucide-settings", besideDiscs: true)) { _ in
                    close()
                    settings()
                }
                if let requestCounts {
                    MenuRow(title: Text("Request counts"), lead: .icon("lucide-circle-dot", besideDiscs: true)) { _ in
                        close()
                        requestCounts()
                    }
                }
            }
            .menuChecks(true)
        }
    }
}
