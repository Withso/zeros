import SwiftUI
import UIKit
import ZerosCore

struct SettingsView: View {
    let session: SessionStore
    @Environment(\.dismiss) private var dismiss
    @State private var signingOut = false
    @ScaledMetric(relativeTo: .title3) private var avatarSide = 44.0

    var body: some View {
        NavigationStack {
            List {
                Group {
                    if let user = session.identity.value?.user {
                        Section {
                            // Leading words keep the row human-readable for VoiceOver: an email address alone fails the audit.
                            HStack(spacing: 12) {
                                Text(verbatim: (user.displayName ?? user.email).first.map { String($0).uppercased() } ?? "·")
                                    .font(.title3.weight(.semibold)).foregroundStyle(Color("violet-text"))
                                    .frame(width: avatarSide, height: avatarSide)
                                    .background(Color("violet-bg"), in: .circle)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Signed in as").font(.footnote).foregroundStyle(ZerosColor.secondary)
                                    Text(user.displayName ?? user.email).font(.headline).foregroundStyle(ZerosColor.ink)
                                    if user.displayName != nil {
                                        Text(user.email).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                                    }
                                }
                            }
                            .accessibilityElement(children: .combine)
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
                    }
                    if let account = session.native, account.phase == .signedIn {
                        Section {
                            Button(role: .destructive) { signingOut = true } label: {
                                HStack {
                                    Text("Sign out")
                                    Spacer()
                                    Image("lucide-log-out").accessibilityHidden(true)
                                }
                                .foregroundStyle(Color("red-text"))
                            }
                        }
                        if let notice = account.notice { Section { Text(notice).foregroundStyle(ZerosColor.secondary) } }
                    }
                    Section {
                        Text(verbatim: AppDetails.current.name + " " + AppDetails.current.version)
                            .font(.footnote).foregroundStyle(ZerosColor.secondary)
                            .frame(maxWidth: .infinity)
                            .listRowBackground(Color.clear)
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
            .confirmationDialog("Sign out", isPresented: $signingOut, titleVisibility: .visible) {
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
                        Text("Copy details")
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

    @MainActor static var current: AppDetails {
        let info = Bundle.main.infoDictionary ?? [:]
        let short = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        let name = info["CFBundleDisplayName"] as? String ?? info["CFBundleName"] as? String ?? "Zeros"
        return AppDetails(name: name, version: "\(short) (\(build))", system: UIDevice.current.systemVersion, device: model)
    }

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
