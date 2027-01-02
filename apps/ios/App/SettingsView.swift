import SwiftUI
import UIKit
import ZerosCore

/// One plain list, pushed from the avatar menu as on the Settings board: your account on top, then the
/// organization, Support and the two policies, and Sign out last, in red. The app's version sits at the bottom.
struct SettingsView: View {
    let session: SessionStore
    @Environment(\.dismiss) private var dismiss
    @State private var signingOut = false

    private var organization: (current: String, name: String)? {
        guard let current = session.scope?.key.organizationID, session.organizations.count > 1,
              let name = session.organizations.first(where: { $0.id == current })?.name else { return nil }
        return (current, name)
    }

    var body: some View {
        List {
            Group {
                ScreenHeading(title: Text("Settings"))
                if let user = session.identity.value?.user {
                    NavigationLink {
                        AccountView(session: session, user: user)
                    } label: {
                        HStack(spacing: 14) {
                            AccountRow(user: user)
                            Spacer(minLength: 8)
                            RowChevron()
                        }
                        .padding(.top, 6).padding(.bottom, 16)
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .accessibilityIdentifier("settings-account")
                    .settingsRow(last: organization == nil)
                }
                if let organization {
                    Menu {
                        Picker("Organization", selection: Binding(get: { organization.current }, set: { id in
                            dismiss()
                            session.select(id)
                        })) {
                            ForEach(session.organizations, id: \.id) { Text($0.name).tag($0.id) }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        SettingsValueRow(title: "Organization", value: Text(verbatim: organization.name)) {
                            Image("lucide-chevrons-up-down").font(.caption2).foregroundStyle(ZerosColor.quiet)
                                .accessibilityHidden(true)
                        }
                    }
                    .accessibilityLabel("Organization")
                    .accessibilityValue(organization.name)
                    .accessibilityIdentifier("settings-organization")
                    .settingsRow(last: true)
                }
                NavigationLink {
                    SupportView()
                } label: {
                    SettingsValueRow(title: "Support") { RowChevron() }
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .settingsRow(first: true)
                PolicyRow(title: "Privacy Policy", address: "https://zeros.build/privacy").settingsRow()
                PolicyRow(title: "Terms of Service", address: "https://zeros.build/terms")
                    .settingsRow(last: true)
                if let account = session.native, account.phase == .signedIn || account.deletion != nil {
                    SignOutRow(title: "Sign out") {
                        // An account that waits for its deletion has only this session left.
                        if account.deletion == nil { signingOut = true } else { Task { await account.logout(.current) } }
                    }
                        .settingsRow(first: true, last: true, line: false)
                    if let notice = account.notice {
                        Text(notice).boardFont(13).foregroundStyle(ZerosColor.secondary)
                            .settingsRow(line: false)
                    }
                }
            }
        }
        // Plain rows on the canvas with hairlines, as the Settings board draws them.
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .headingTitle(String(localized: "Settings"))
        // At the bottom of the screen, as on the board; a long list scrolls above it.
        .safeAreaInset(edge: .bottom) {
            Text(verbatim: AppDetails.current.footer)
                .font(.footnote).foregroundStyle(ZerosColor.secondary)
                .frame(maxWidth: .infinity).padding(.top, 8).padding(.bottom, 8)
                .background(ZerosColor.canvas)
        }
        .disabled(session.native?.working == true)
        .tint(Color(uiColor: .label))
        .signOutDialog(session: session, isPresented: $signingOut)
    }
}

/// A Settings row as the board draws it: 17pt words, the value in 16pt grey, and the row's small glyph at the end.
private struct SettingsValueRow<Accessory: View>: View {
    let title: LocalizedStringKey
    var value: Text?
    var tone = ZerosColor.ink
    @ViewBuilder let accessory: () -> Accessory

    var body: some View {
        HStack(spacing: 8) {
            Text(title).foregroundStyle(tone).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if let value {
                value.font(.callout).foregroundStyle(ZerosColor.secondary).multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
            accessory()
        }
        // A long value takes more lines: they keep their distance from the hairlines.
        .padding(.vertical, 12)
        .frame(minHeight: 52).contentShape(.rect)
    }
}

extension SettingsValueRow where Accessory == EmptyView {
    init(title: LocalizedStringKey, value: Text?) {
        self.init(title: title, value: value, accessory: { EmptyView() })
    }
}

private extension View {
    /// The board's rows: the 20pt margin and a hairline from the row's edge between rows; a group's last row draws it
    /// the full width, and the next group starts 15pt below.
    func settingsRow(first: Bool = false, last: Bool = false, line: Bool = true) -> some View {
        listRowInsets(EdgeInsets(top: first ? 15 : 0, leading: 20, bottom: 0, trailing: 20))
            .listRowBackground(ZerosColor.canvas)
            .listRowSeparatorTint(ZerosColor.ink.opacity(0.08))
            .listRowSeparator(.hidden, edges: .top)
            .listRowSeparator(line ? .visible : .hidden, edges: .bottom)
            .alignmentGuide(.listRowSeparatorLeading) { _ in last ? -20 : 0 }
    }
}

/// The avatar, name and email, as the Settings board draws the account: a 52pt avatar, the name in 19pt, the email
/// under it.
private struct AccountRow: View {
    let user: CloudMeUser

    var body: some View {
        HStack(spacing: 14) {
            AvatarDisc(name: user.displayName ?? user.email, side: 52)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: user.displayName ?? user.email)
                    .boardFont(19, weight: .semibold, relativeTo: .title3).foregroundStyle(ZerosColor.ink)
                if user.displayName != nil {
                    Text(verbatim: user.email).font(.subheadline).foregroundStyle(ZerosColor.quiet)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        // Leading words keep the row human-readable for VoiceOver: an email address alone fails the audit.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Account, \(user.spoken)"))
    }
}

private extension CloudMeUser {
    var spoken: String {
        guard let name = displayName else { return email }
        return name + ", " + email
    }
}

/// Who you are signed in as, how and since when, with the account's action, as on the board's Account screen.
struct AccountView: View {
    let session: SessionStore
    let user: CloudMeUser
    @State private var signingOut = false

    var body: some View {
        List {
            Group {
                ScreenHeading(title: Text("Account"))
                // The account in the middle, as on the board: a 76pt avatar, the name in 22pt bold, the email under it.
                VStack(spacing: 0) {
                    AvatarDisc(name: user.displayName ?? user.email, side: 76)
                    Text(verbatim: user.displayName ?? user.email)
                        .boardFont(22, weight: .bold, relativeTo: .title2).foregroundStyle(ZerosColor.ink)
                        .padding(.top, 14)
                    if user.displayName != nil {
                        Text(verbatim: user.email).font(.subheadline).foregroundStyle(ZerosColor.quiet).padding(.top, 8)
                    }
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity)
                .padding(.top, 10).padding(.bottom, 22)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text("Account, \(user.spoken)"))
                .settingsRow()
                // How and when this iPhone signed in, as the board writes them; a sign-in saved before the app kept them
                // shows neither.
                if let method = session.native?.signIn?.method.flatMap(Self.methodName) {
                    SettingsValueRow(title: "Signed in with", value: Text(method)).settingsRow()
                        .accessibilityElement(children: .combine)
                }
                if let since = session.native?.signIn?.since {
                    SettingsValueRow(title: "This iPhone", value: Text("Signed in \(since, format: .dateTime.day().month())"))
                        .settingsRow()
                        .accessibilityElement(children: .combine)
                }
                SettingsValueRow(title: "Organizations", value: Text(session.organizations.count.formatted()))
                    .settingsRow(last: true)
                    .accessibilityElement(children: .combine)
                // Delete account joins this group once the server can schedule a deletion (App Store decision 12).
                if let account = session.native, account.phase == .signedIn {
                    SignOutRow(title: "Sign out…") { signingOut = true }.settingsRow(first: true)
                    // The dialog opens from here, so what "My other devices" did shows here too.
                    if let notice = account.notice {
                        Text(notice).boardFont(13).foregroundStyle(ZerosColor.secondary).settingsRow(line: false)
                    }
                }
                Text("Name and email are changed where you signed up.")
                    .font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 10)
                    .settingsRow(line: false)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .headingTitle(String(localized: "Account"))
        .tint(Color(uiColor: .label))
        // As in Settings: one account action at a time, or a sign-out picked meanwhile would be dropped.
        .disabled(session.native?.working == true)
        .signOutDialog(session: session, isPresented: $signingOut)
    }
}

extension AccountView {
    /// The sign-in provider's method, named as on the Account board ("Google"). Nil for one it doesn't name.
    static func methodName(_ method: String) -> LocalizedStringResource? {
        switch method {
        case "GoogleOAuth": "Google"
        case "GitHubOAuth": "GitHub"
        case "AppleOAuth": "Apple"
        case "MicrosoftOAuth": "Microsoft"
        case "Password": "Email and password"
        case "MagicAuth": "Email code"
        case "Passkey": "Passkey"
        case "SSO": "Single sign-on"
        default: nil
        }
    }
}

/// A policy opens its live web page; the small arrow says it leaves the app's list.
private struct PolicyRow: View {
    let title: LocalizedStringKey
    let address: String

    var body: some View {
        Link(destination: URL(string: address)!) {
            SettingsValueRow(title: title) { RowChevron(image: "lucide-arrow-up-right") }
        }
    }
}

/// Sign out in red with its Lucide icon, last in the list.
private struct SignOutRow: View {
    let title: LocalizedStringKey
    let action: () -> Void

    var body: some View {
        Button(role: .destructive, action: action) {
            SettingsValueRow(title: title, tone: Color("red-text")) {
                Image("lucide-log-out").font(.subheadline).foregroundStyle(Color("red-text")).accessibilityHidden(true)
            }
        }
    }
}

private extension View {
    /// One dialog, three reaches: this iPhone only, your other devices, or everywhere.
    func signOutDialog(session: SessionStore, isPresented: Binding<Bool>) -> some View {
        confirmationDialog("Sign out", isPresented: isPresented, titleVisibility: .visible) {
            if let account = session.native {
                Button("This iPhone") { Task { await account.logout(.current) } }
                Button("My other devices") { Task { await account.revokeOthers() } }
                Button("Everywhere", role: .destructive) { Task { await account.logout(.all) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Signing out of this iPhone removes the chats saved on it.")
        }
    }
}

/// Details a person can paste into a support email. Nothing from their chats is included.
struct SupportView: View {
    @State private var copied = false

    var body: some View {
        let details = AppDetails.current
        return List {
            Group {
                ScreenHeading(title: Text("Support"))
                // A quiet title over the rows, as on the board; the default grey header fails the contrast audit.
                BoardSectionTitle(title: "About this app", top: 2, bottom: 4)
                    .listRowSeparator(.hidden)
                row("Version", details.version)
                row("iOS", details.system)
                row("Device", details.device)
                Button {
                    UIPasteboard.general.string = details.summary
                    copied = true
                } label: {
                    SettingsValueRow(title: "Copy details", tone: Color("accent-text")) {
                        if copied { Image(systemName: "checkmark").foregroundStyle(.primary).accessibilityLabel("Copied") }
                    }
                }
                .accessibilityIdentifier("copy-details")
                .settingsRow(last: true)
            }
        }
        // Pushed screens don't inherit Settings' tint, and the accent colour on a grey row only nearly passes contrast.
        .tint(Color(uiColor: .label))
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .headingTitle(String(localized: "Support"))
    }

    private func row(_ label: LocalizedStringKey, _ value: String) -> some View {
        SettingsValueRow(title: label, value: Text(verbatim: value))
            .accessibilityElement(children: .combine)
            .settingsRow()
    }
}

struct AppDetails: Equatable {
    let name: String
    let version: String
    let system: String
    let device: String

    var summary: String { "\(name) \(version) · iOS \(system) · \(device)" }
    /// "Zeros for iOS 1.0 (1004)", under the Settings list.
    var footer: String { "\(name) for iOS \(version)" }

    @MainActor static var current: AppDetails {
        let info = Bundle.main.infoDictionary ?? [:]
        let short = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        let name = info["CFBundleDisplayName"] as? String ?? info["CFBundleName"] as? String ?? "Zeros"
        return AppDetails(name: name, version: "\(short) (\(build))", system: UIDevice.current.systemVersion,
                          device: deviceName(ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"], model: model))
    }

    /// The name people know their iPhone by ("iPhone 17"), as on the Support board. The simulator names itself;
    /// a model newer than this list keeps its hardware identifier, which support can still read.
    static func deviceName(_ simulated: String?, model: String) -> String {
        if let simulated, !simulated.isEmpty { return simulated }
        return marketingNames[model] ?? model
    }

    private static let marketingNames: [String: String] = [
        "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max",
        "iPhone12,8": "iPhone SE (2nd generation)",
        "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12", "iPhone13,3": "iPhone 12 Pro",
        "iPhone13,4": "iPhone 12 Pro Max",
        "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro",
        "iPhone14,3": "iPhone 13 Pro Max", "iPhone14,6": "iPhone SE (3rd generation)",
        "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus", "iPhone15,2": "iPhone 14 Pro",
        "iPhone15,3": "iPhone 14 Pro Max",
        "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus", "iPhone16,1": "iPhone 15 Pro",
        "iPhone16,2": "iPhone 15 Pro Max",
        "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,1": "iPhone 16 Pro",
        "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,5": "iPhone 16e",
        "iPhone18,3": "iPhone 17", "iPhone18,4": "iPhone Air", "iPhone18,1": "iPhone 17 Pro",
        "iPhone18,2": "iPhone 17 Pro Max",
    ]

    /// The hardware identifier (for example iPhone17,3). The simulator reports its host's CPU, so it names the device it simulates.
    private static var model: String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var system = utsname()
        uname(&system)
        return withUnsafeBytes(of: &system.machine) { bytes in
            String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
        }
    }
}
