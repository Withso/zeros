import SwiftUI
import ZerosCore

nonisolated struct NewChatPlan: Codable, Sendable {
    let id: String
    let title: String
    let markdown: String

    // Absent for the existing read-only copies and for approvals without a written plan.
    var sourceChatID: String?
    var planID: String?

    static func committed(from key: ChatCacheKey, cache: any AppCache) async throws -> [String: ChatPlanDestination] {
        let workspace = key.workspace
        let scope = SavedReadScope.workspace(organizationID: workspace.organizationID, workspaceID: workspace.workspaceID)
        let name = ChatPlanDestination.handoffs(from: key.chatID)
        guard let saved = try await cache.savedRead(name, in: scope, of: workspace.account) else { return [:] }
        return try JSONDecoder().decode([String: ChatPlanDestination].self, from: saved.value)
    }

    static func read(_ key: ChatCacheKey, cache: any AppCache) async -> Self? {
        let workspace = key.workspace
        let scope = SavedReadScope.workspace(organizationID: workspace.organizationID, workspaceID: workspace.workspaceID)
        guard let saved = try? await cache.savedRead(ChatPlanDestination.plan(in: key.chatID), in: scope, of: workspace.account) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: saved.value)
    }

    func save(_ key: ChatCacheKey, cache: any AppCache) async throws {
        let workspace = key.workspace
        let scope = SavedReadScope.workspace(organizationID: workspace.organizationID, workspaceID: workspace.workspaceID)
        let change = SavedReadChange(ChatPlanDestination.plan(in: key.chatID), in: scope, value: try JSONEncoder().encode(self))
        try await cache.save([change], of: workspace.account, at: Date())
    }
}

extension SessionModel {
    func implement(_ content: SendContent, options: SendOptions, done: @escaping @MainActor () -> Void) {
        guard !startingPlan, canStartChat, case .plan(let plan) = desk.front else { return }
        startingPlan = true
        let written: String? = if case .written(let id) = plan.source { id } else { nil }
        let transfer = NewChatPlan(id: UUID().uuidString.lowercased(), title: listedChat.name, markdown: plan.plan.markdown,
                                   sourceChatID: key.chatID, planID: written)
        Task {
            defer { startingPlan = false }
            let loading = workspaces.agentOptions(workspace)?.loading == true
            await waitForNewChatOptions()
            let selected = loading ? desk.implementationOptions : options
            do {
                if let written, try await NewChatPlan.committed(from: key, cache: scope.cache)[written] != nil {
                    if canStartChat { done() }
                    return
                }
                guard store.isVisible, canStartChat, desk.front == .plan(plan),
                      let chat = workspaces.startSession(in: workspace, fresh: true),
                      let target = scope.chats.store(for: chat) else { return }
                try await transfer.save(chat, cache: scope.cache)
                await target.sender.load()
                guard store.isVisible, canStartChat, desk.front == .plan(plan), scope.authorizes(.chat(chat)) else { return }
                target.newChatPlan = transfer
                target.picked = AgentChoice(agent: selected.agent.rawValue, model: selected.model ?? "", effort: selected.effort,
                                            speed: selected.speed, permissionMode: selected.permissionMode?.rawValue ?? "")
                try await target.sender.send(content, options: selected, id: transfer.id)
                guard canStartChat else { return }
                done()
                if store.isVisible { open(chat: chat) }
            } catch {
                say(SessionNotice(id: "new-chat", words: String(localized: "Couldn’t save this message. Try again.")))
            }
        }
    }
}

struct NewChatPlanLine: View {
    let transfer: NewChatPlan
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 6) {
                Text("Plan from “\(transfer.title)”").boardFont(16, relativeTo: .callout).lineLimit(1)
                RowChevron()
            }
            .foregroundStyle(ZerosColor.secondary)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("new-chat-plan")
        .sheet(isPresented: $open) { SessionPlanSheet(plan: SessionPlan(markdown: transfer.markdown)) }
    }
}
