import SwiftUI
import ZerosCore

/// A chat you can bring along: its title, the repository of its workspace, and when it was last used.
nonisolated struct ComposerChat: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let repository: String
    let usedAt: Date
}

/// "Add a chat": the agent gets what was said in the ones you pick.
struct ComposerChatsSheet: View {
    /// The other chats of this workspace, and those of the others, the newest first.
    let here: [ComposerChat]
    let elsewhere: [ComposerChat]
    /// The picked ones, in the order you tapped.
    let add: ([String]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var picked: [String] = []

    var body: some View {
        let here = Self.named(search, in: self.here), elsewhere = Self.named(search, in: self.elsewhere)
        NavigationStack {
            List {
                group("This workspace", here) { RowAge.words($0.usedAt) }
                group("Other workspaces", elsewhere) { "\($0.repository) · \(RowAge.words($0.usedAt))" }
            }
            .listSectionSpacing(0)
            .overlay {
                if !search.isEmpty, here.isEmpty, elsewhere.isEmpty { ContentUnavailableView.search(text: search) }
            }
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search chats")
            // The tick stays in reach while you search.
            .searchPresentationToolbarBehavior(.avoidHidingContent)
            .autocorrectionDisabled()
            .navigationTitle("Add a chat").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .confirm) {
                        add(picked)
                        dismiss()
                    }
                    .buttonStyle(.glassProminent).tint(ZerosColor.ink).foregroundStyle(ZerosColor.canvas)
                    .disabled(picked.isEmpty)
                    .accessibilityIdentifier("chats-done")
                }
            }
        }
        .tint(ZerosColor.ink)
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private func group(_ title: LocalizedStringKey, _ chats: [ComposerChat],
                                    detail: @escaping (ComposerChat) -> String) -> some View {
        if !chats.isEmpty {
            Section {
                ForEach(chats) { chat in row(chat, detail: detail(chat)) }
            } header: {
                Text(title).boardFont(14).foregroundStyle(ZerosColor.quiet)
                    .listRowInsets(EdgeInsets(top: 16, leading: 16, bottom: 10, trailing: 16))
            }
        }
    }

    private func row(_ chat: ComposerChat, detail: String) -> some View {
        let isPicked = picked.contains(chat.id)
        return Button {
            if isPicked { picked.removeAll { $0 == chat.id } } else { picked.append(chat.id) }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: chat.title).font(.body).foregroundStyle(ZerosColor.ink)
                    Text(verbatim: detail).boardFont(14).foregroundStyle(ZerosColor.quiet)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                ComposerCheck(isOn: isPicked)
            }
            .padding(.vertical, 8)
            .frame(minHeight: 58)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .alignmentGuide(.listRowSeparatorTrailing) { $0.width + 16 }
        .accessibilityAddTraits(isPicked ? .isSelected : [])
        .accessibilityIdentifier("chat-" + chat.id)
    }

    /// The chats whose title has these words in it.
    static func named(_ search: String, in chats: [ComposerChat]) -> [ComposerChat] {
        let words = search.trimmingCharacters(in: .whitespaces)
        return words.isEmpty ? chats : chats.filter { $0.title.localizedStandardContains(words) }
    }
}

/// A round check, for a list where you can pick several.
struct ComposerCheck: View {
    let isOn: Bool

    var body: some View {
        ZStack {
            if isOn {
                Circle().fill(ZerosColor.ink)
                Image("lucide-check").font(.system(size: 14, weight: .bold)).foregroundStyle(ZerosColor.canvas)
            } else {
                Circle().strokeBorder(Color(white: 0.37), lineWidth: 1.5)
            }
        }
        .frame(width: 24, height: 24)
        .accessibilityHidden(true)
    }
}
