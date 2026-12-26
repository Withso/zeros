import SwiftUI

/// The avatar in the bar's corner, as on Home, with Apple's own button and menu: the organizations with a check on the one
/// you are in, then Settings.
struct AccountMenu: View {
    let session: SessionStore
    var current: String?
    let settings: () -> Void
    var requestCounts: (() -> Void)?

    var body: some View {
        Menu {
            OrganizationChoices(session: session, current: current, settings: settings, requestCounts: requestCounts)
        } label: {
            AvatarLetter(name: session.accountName)
        }
        .menuOrder(.fixed)
        // As on the Accessibility board: "Account and organization, Zeros".
        .accessibilityLabel("Account and organization")
        .accessibilityValue(session.organizations.first { $0.id == current }?.name ?? "")
        .accessibilityIdentifier("Organization")
    }
}

/// What the avatar's menu holds.
struct OrganizationChoices: View {
    let session: SessionStore
    var current: String?
    let settings: () -> Void
    var requestCounts: (() -> Void)?

    var body: some View {
        if !session.organizations.isEmpty {
            Section("Organization") {
                ForEach(session.organizations, id: \.id) { organization in
                    // A menu checks what is on; choosing the one you are in changes nothing.
                    Toggle(isOn: Binding { organization.id == current } set: { _ in
                        if organization.id != current { session.select(organization.id) }
                    }) {
                        Label { Text(verbatim: organization.name) } icon: { Image(uiImage: AvatarDisc.image(organization.name)) }
                    }
                }
            }
        }
        Section {
            Button(action: settings) { Label("Settings", image: "lucide-settings") }
            if let requestCounts {
                Button(action: requestCounts) { Label("Request counts", image: "lucide-circle-dot") }
            }
        }
    }
}
