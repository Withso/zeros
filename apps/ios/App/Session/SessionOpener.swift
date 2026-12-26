import SwiftUI
import ZerosCore

/// Which chat a workspace opens on.
enum SessionOpening {
    /// The chat that waits for you, else the one you looked at last on this phone, else the one that changed last. A
    /// closed chat opens only when there is no other.
    static func chat(of chats: [CloudChatSummary], waiting: Set<String>, last: String?) -> String? {
        let open = chats.filter { !isClosed($0) }
        let candidates = open.isEmpty ? chats : open
        if let asking = candidates.filter({ waiting.contains($0.id) }).max(by: isOlder) { return asking.id }
        if let last, candidates.contains(where: { $0.id == last }) { return last }
        return candidates.max(by: isOlder)?.id
    }

    private static func isClosed(_ chat: CloudChatSummary) -> Bool { chat.fields["archived"] == .bool(true) }

    private static func isOlder(_ left: CloudChatSummary, _ right: CloudChatSummary) -> Bool { changed(left) < changed(right) }

    private static func changed(_ chat: CloudChatSummary) -> Double {
        switch chat.fields["updatedAt"] ?? chat.fields["createdAt"] {
        case .integer(let value): Double(value)
        case .number(let value): value
        default: 0
        }
    }
}

/// A workspace opened from Home or a link: its chat takes this screen's place as soon as it is known which one that is.
/// Until then it looks like the chat that comes.
struct SessionOpener: View {
    let scope: OrganizationStores
    let key: ChatCacheKey.Workspace
    let open: (ChatCacheKey) -> Void

    private var workspaces: WorkspaceStore { scope.workspaces }
    private var detail: Resource<WorkspaceDetail>? { workspaces.detail(key) }

    private enum Next: Equatable { case chat(String), first }

    private var next: Next? {
        guard let list = workspaces.sessions(in: key), let chats = list.value?.chats else { return nil }
        if let id = SessionOpening.chat(of: chats, waiting: scope.chats.waiting(in: key), last: scope.chats.lastShown[key]) {
            return .chat(id)
        }
        // Nothing was written here yet. Only once the list is read: a saved copy can be older than the first chat.
        return list.loading ? nil : .first
    }

    private var failed: Bool {
        detail?.value == nil ? detail?.failed == true
            : workspaces.sessions(in: key)?.value == nil && workspaces.sessions(in: key)?.failed == true
    }

    var body: some View {
        Group {
            if case .unavailableInThisVersion = detail?.value, next == .first || failed {
                // What was said there can still be read, so this stands only where there is no chat.
                QuietScreen(line: "Not available in this version")
            } else if failed {
                QuietScreen(line: scope.chats.online ? "Couldn’t load this chat" : "You’re offline", button: "Try again") {
                    Task { await workspaces.openWorkspace(key) }
                }
            } else if next == .first, !workspaces.canStartSession(in: key) {
                QuietScreen(line: "No chats yet")
            } else {
                SessionSkeleton()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ZerosColor.canvas)
        .navigationTitle(workspaces.document(key).map { $0.title ?? $0.name } ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: next, initial: true) { _, next in
            switch next {
            case .chat(let id): open(ChatCacheKey(workspace: key, chatID: id))
            case .first: if let chat = workspaces.startSession(in: key) { open(chat) }
            case nil: break
            }
        }
    }
}
