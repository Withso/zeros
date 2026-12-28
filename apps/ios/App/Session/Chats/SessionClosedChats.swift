import SwiftUI
import ZerosCore

/// The closed chats, the last closed first. A tap opens one to read; "Open again" brings it back.
struct SessionClosedChats: View {
    let model: SessionModel
    @State private var words = ""

    var body: some View {
        let query = words.trimmingCharacters(in: .whitespacesAndNewlines)
        let found = Self.found(query, in: model.closedChats)
        List {
            ForEach(found) { chat in
                SessionClosedChatRow(chat: chat) { go(chat) }
                    .swipeActions(edge: .trailing) { reopen(chat).tint(Color(uiColor: .darkGray)) }
                    .contextMenu { reopen(chat) }
            }
        }
        .listStyle(.insetGrouped)
        .contentMargins(.top, 8, for: .scrollContent)
        .overlay { if found.isEmpty, !query.isEmpty { SessionNothingFound(words: query) } }
        .searchable(text: $words, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search")
        .autocorrectionDisabled()
        .navigationTitle("Closed chats")
        .navigationBarTitleDisplayMode(.inline)
    }

    static func found(_ query: String, in chats: [WorkspaceChat]) -> [WorkspaceChat] {
        query.isEmpty ? chats : chats.filter { $0.name.localizedStandardContains(query) }
    }

    @ViewBuilder private func reopen(_ chat: WorkspaceChat) -> some View {
        if model.canEditChats {
            Button {
                model.sheet = nil
                model.reopen(chat)
            } label: { Label { Text("Open again") } icon: { Image("lucide-rotate-ccw") } }
        }
    }

    private func go(_ chat: WorkspaceChat) {
        model.sheet = nil
        model.show(chat)
    }
}

private struct SessionClosedChatRow: View {
    let chat: WorkspaceChat
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: chat.name).font(.body).foregroundStyle(ZerosColor.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    if let date = chat.closedAt {
                        Text("Closed \(SessionDay.words(date, inside: true))").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    } else if let date = chat.date {
                        Text(verbatim: SessionDay.words(date)).font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    }
                }
                Spacer(minLength: 8)
                RowChevron()
            }
            .padding(.vertical, 9).frame(minHeight: 60)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
    }
}

/// Search's own rule for no results.
private struct SessionNothingFound: View {
    let words: String

    var body: some View {
        Text("No results for “\(words)”").font(.body).foregroundStyle(ZerosColor.secondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 32)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
