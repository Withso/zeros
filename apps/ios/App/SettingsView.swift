import SwiftUI
import UIKit
import ZerosCore

/// One plain list, pushed from the avatar menu as on the Settings board: your account on top, then the
/// organization, Support and the two policies, and Sign out last, in red.
struct SettingsView: View {
    let session: SessionStore
    @Environment(\.dismiss) private var dismiss
    @State private var signingOut = false

    var body: some View {
        List {
            Group {
                if let user = session.identity.value?.user {
                    Section {
                        NavigationLink {
                            AccountView(session: session, user: user)
                        } label: {
                            AccountHeader(user: user)
                        }
                        .accessibilityIdentifier("settings-account")
                    }
                }
                if let current = session.scope?.key.organizationID, session.organizations.count > 1 {
                    Section {
                        Picker("Organization", selection: Binding(get: { current }, set: { id in
                            dismiss()
                            session.select(id)
                        })) {
                            ForEach(session.organizations, id: \.id) { Text($0.name).tag($0.id) }
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("settings-organization")
                    }
                }
                Section {
                    NavigationLink("Support") { SupportView() }
                    PolicyRow(title: "Privacy Policy", address: "https://zeros.build/privacy")
                    PolicyRow(title: "Terms of Service", address: "https://zeros.build/terms")
                }
                if let account = session.native, account.phase == .signedIn {
                    Section {
                        SignOutRow(title: "Sign out") { signingOut = true }
                    }
                    if let notice = account.notice { Section { Text(notice).foregroundStyle(ZerosColor.secondary) } }
                }
                Section {
                    Text(verbatim: AppDetails.current.footer)
                        .font(.footnote).foregroundStyle(ZerosColor.secondary)
                        .frame(maxWidth: .infinity)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }
            .listRowBackground(ZerosColor.canvas)
        }
        // Plain rows on the canvas with separators, as the Settings board draws them.
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .disabled(session.native?.working == true)
        .tint(Color(uiColor: .label))
        .navigationTitle("Settings")
        .signOutDialog(session: session, isPresented: $signingOut)
    }
}

/// The avatar, name and email, as the Settings and Account boards draw the account.
private struct AccountHeader: View {
    let user: CloudMeUser
    @ScaledMetric(relativeTo: .title3) private var avatarSide = 44.0

    var body: some View {
        HStack(spacing: 12) {
            Text(verbatim: (user.displayName ?? user.email).first.map { String($0).uppercased() } ?? "·")
                .font(.title3.weight(.semibold)).foregroundStyle(Color("violet-text"))
                .frame(width: avatarSide, height: avatarSide)
                .background(Color("violet-bg"), in: .circle)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: user.displayName ?? user.email).font(.title3.weight(.semibold)).foregroundStyle(ZerosColor.ink)
                if user.displayName != nil {
                    Text(verbatim: user.email).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                }
            }
        }
        .padding(.vertical, 4)
        // Leading words keep the row human-readable for VoiceOver: an email address alone fails the audit.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Account, \(spoken)"))
    }

    private var spoken: String {
        guard let name = user.displayName else { return user.email }
        return name + ", " + user.email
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
                Section { AccountHeader(user: user) }
                Section {
                    // How and when this iPhone signed in, as the board writes them; a sign-in saved before the app kept
                    // them shows neither.
                    if let method = session.native?.signIn?.method.flatMap(Self.methodName) {
                        LabeledContent { Text(method) } label: { Text("Signed in with") }
                    }
                    if let since = session.native?.signIn?.since {
                        LabeledContent { Text("Signed in \(since, format: .dateTime.day().month())") } label: { Text("This iPhone") }
                    }
                    LabeledContent("Organizations", value: session.organizations.count.formatted())
                }
                Section {
                    // Delete account joins this row once the server can schedule a deletion (App Store decision 12).
                    if let account = session.native, account.phase == .signedIn {
                        SignOutRow(title: "Sign out…") { signingOut = true }
                        // The dialog opens from here, so what "My other devices" did shows here too.
                        if let notice = account.notice { Text(notice).foregroundStyle(ZerosColor.secondary) }
                    }
                } footer: {
                    Text("Name and email are changed where you signed up.")
                        .foregroundStyle(ZerosColor.secondary)
                }
            }
            .listRowBackground(ZerosColor.canvas)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .tint(Color(uiColor: .label))
        // As in Settings: one account action at a time, or a sign-out picked meanwhile would be dropped.
        .disabled(session.native?.working == true)
        .navigationTitle("Account")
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

/// A policy opens its live web page; the arrow says it leaves the app's list.
private struct PolicyRow: View {
    let title: LocalizedStringKey
    let address: String

    var body: some View {
        Link(destination: URL(string: address)!) {
            HStack {
                Text(title).foregroundStyle(ZerosColor.ink)
                Spacer()
                Image("lucide-arrow-up-right").font(.footnote).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            .contentShape(.rect)
        }
    }
}

/// Sign out in red with its Lucide icon, last in the list.
private struct SignOutRow: View {
    let title: LocalizedStringKey
    let action: () -> Void

    var body: some View {
        Button(role: .destructive, action: action) {
            HStack {
                Text(title)
                Spacer()
                Image("lucide-log-out").accessibilityHidden(true)
            }
            .foregroundStyle(Color("red-text"))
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
            Section {
                row("Version", details.version)
                row("iOS", details.system)
                row("Device", details.device)
                Button {
                    UIPasteboard.general.string = details.summary
                    copied = true
                } label: {
                    HStack {
                        Text("Copy details").foregroundStyle(Color("accent-text"))
                        Spacer()
                        if copied { Image(systemName: "checkmark").foregroundStyle(.primary).accessibilityLabel("Copied") }
                    }
                }
                .accessibilityIdentifier("copy-details")
            } header: {
                // The default grey header fails the contrast audit, as in the agent sheet.
                Text("About this app").font(.subheadline.weight(.semibold)).foregroundStyle(.primary).textCase(nil)
            }
            .listRowBackground(ZerosColor.canvas)
        }
        // Pushed screens don't inherit Settings' tint, and the accent colour on a grey row only nearly passes contrast.
        .tint(Color(uiColor: .label))
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(ZerosColor.canvas)
        .navigationTitle("Support")
    }

    private func row(_ label: LocalizedStringKey, _ value: String) -> some View {
        HStack {
            Text(label)
            Spacer()
            Text(value)
        }
        .accessibilityElement(children: .combine)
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
