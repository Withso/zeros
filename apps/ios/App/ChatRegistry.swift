import Observation
import ZerosCore

@MainActor @Observable
final class ChatStore {
    struct ComposerSelection: Equatable {
        var model: String?
        var effort: String?
    }

    let key: ChatCacheKey
    let transcript = Resource<ChatCacheRead>()
    let queue = Resource<CloudChatPromptPages>()
    var selection = ComposerSelection()
    var metadata: CloudChatSummary? { lookup(key) }
    private let cache: any ChatCache
    private let transport: any ShellTransport
    private let lookup: (ChatCacheKey) -> CloudChatSummary?

    init(key: ChatCacheKey, cache: any ChatCache, transport: any ShellTransport,
         metadata: @escaping (ChatCacheKey) -> CloudChatSummary?) {
        self.key = key
        self.cache = cache
        self.transport = transport
        lookup = metadata
    }

    func open() async {
        await transcript.load { [cache, key] in try await cache.read(key) }
    }

    func loadQueue(next: Bool = false) async {
        let prior = next ? queue.value : nil
        if next && prior?.nextAfter == nil { return }
        await queue.load { [transport, key] in
            let query = CloudPromptListQuery(chatId: key.chatID, after: prior?.nextAfter ?? "0", includePayload: .omitted)
            let page = try await transport.prompts(key, query: query)
            guard page.items.allSatisfy({ $0.receipt.workspaceId == key.workspace.workspaceID && $0.receipt.chatId == key.chatID }) else {
                throw ShellError.mismatchedOwner
            }
            guard var pages = prior else { return CloudChatPromptPages(page) }
            try pages.append(page)
            return pages
        }
    }

    func invalidate() {
        transcript.invalidate()
        queue.invalidate()
        selection = ComposerSelection()
    }
}

@MainActor
final class ChatRegistry {
    private struct WeakStore {
        weak var store: ChatStore?
    }

    private let cache: any ChatCache
    private let capacity: Int
    private let owner: OrganizationKey
    private let transport: any ShellTransport
    private let metadata: (ChatCacheKey) -> CloudChatSummary?
    private var recent: [ChatStore] = []
    private var entries: [ChatCacheKey: WeakStore] = [:]
    private var valid = true

    init(owner: OrganizationKey, cache: any ChatCache, transport: any ShellTransport,
         metadata: @escaping (ChatCacheKey) -> CloudChatSummary?, capacity: Int = 12) {
        self.owner = owner
        self.transport = transport
        self.metadata = metadata
        self.cache = cache
        self.capacity = max(1, capacity)
    }

    func store(for key: ChatCacheKey) -> ChatStore? {
        guard valid, owner.workspace(key.workspace.workspaceID) == key.workspace else { return nil }
        entries = entries.filter { $0.value.store != nil }
        // Open windows may still own a store beyond the strong retention limit.
        let store = entries[key]?.store ?? ChatStore(key: key, cache: cache, transport: transport, metadata: metadata)
        recent.removeAll { $0 === store }
        recent.append(store)
        if recent.count > capacity { recent.removeFirst() }
        entries[key] = WeakStore(store: store)
        return store
    }

    func invalidate() {
        valid = false
        for entry in entries.values { entry.store?.invalidate() }
        entries.removeAll()
        recent.removeAll()
    }
}
