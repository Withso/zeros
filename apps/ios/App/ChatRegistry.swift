import Foundation
import Observation
import ZerosCore

@MainActor @Observable
final class ChatStore {
    let key: ChatCacheKey
    private(set) var startNotice: StartNotice?
    private var noticeScope: SavedReadScope {
        .workspace(organizationID: key.workspace.organizationID, workspaceID: key.workspace.workspaceID)
    }

    func saveStart(_ notice: StartNotice) async throws {
        guard startNotice != notice else { return }
        let change = SavedReadChange("workspaceStart.v1", in: noticeScope, value: try JSONEncoder().encode(notice))
        try await cache.save([change], of: key.workspace.account, at: Date())
        startNotice = notice
    }

    func loadStart() async {
        guard startNotice == nil,
              let read = try? await cache.savedRead("workspaceStart.v1", in: noticeScope, of: key.workspace.account),
              let notice = try? JSONDecoder().decode(StartNotice.self, from: read.value), notice.chatID == key.chatID,
              startNotice == nil else { return }
        startNotice = notice
    }
    private(set) var requestedOlder = false
    private(set) var missedLatest = false
    /// When this chat was last brought up to date in this launch, for "Offline · saved 9:12".
    private(set) var readAt: Date?
    /// Where you left the chat in this launch: the id at the top of the screen, or nil when you left it at its end.
    /// Opening it again starts there.
    var place: String? {
        didSet { if place != oldValue { placeTop = nil } }
    }
    /// How far below the top of the screen that message began, less than zero when its first lines were above it. Set after
    /// `place`; without it the message opens at the top.
    @ObservationIgnored var placeTop: CGFloat? {
        didSet { keepsPlace(place, placeTop) }
    }
    /// Keeps the place past this store, which the registry may let go after other chats are opened.
    @ObservationIgnored var keepsPlace: @MainActor (String?, CGFloat?) -> Void = { _, _ in }
    @ObservationIgnored var nameFirst: (String) async -> Void = { _ in }
    @ObservationIgnored var missing: () -> Void = {}
    let context: SessionContextReadings
    let transcript = Resource<TranscriptPage>()
    /// The screen can lay out saved messages while the other parts of the chat read the same rows.
    private(set) var openingRows: TranscriptSnapshot?
    /// Only a cache miss needs first-read lines while waiting for history.
    private(set) var needsHistory = false
    let queue = Resource<CloudChatPromptPages>()
    /// Your messages on their way to this chat.
    let sender: ChatSender
    @ObservationIgnored lazy var planDecisions = SessionPlanDecisions(key)
    /// The agent's live questions and approvals, while the chat on screen listens for them.
    let asks: LiveAskConnection
    /// The agent, model, effort and mode picked in this chat's composer, until the chat closes.
    var picked: AgentChoice?
    var newChatPlan: NewChatPlan?
    /// The first appearance after sending from New chat or New session continues that visit.
    @ObservationIgnored var openingAfterSend = false
    /// The words in `composer`, which alone changes them: whatever you write for this chat goes there.
    private(set) var draft = "" { didSet { if draft != oldValue { drafted(draft, hasFiles) } } }
    /// The message you are writing in this chat, with its pills and uploads.
    let composer: ComposerModel
    var editing: SessionEditing? {
        didSet { if editing == nil { sender.editHistory = nil } }
    }
    /// A live question or a change to sent history needs the current screen.
    @ObservationIgnored weak var screen: SessionModel?
    /// Files wait beside the words.
    var hasFiles: Bool { !composer.items.isEmpty }
    /// Keeps the text past this store and this launch, and says whether files wait beside it.
    @ObservationIgnored var drafted: @MainActor (String, Bool) -> Void = { _, _ in }
    /// Only the chat on screen reads on a change notice; a hidden one catches up when it is opened.
    var isVisible = false
    @ObservationIgnored var shownRows: () -> TranscriptSnapshot? = { nil }
    private var wantedRevision = 0
    private var catchingUp = false
    /// A message here was accepted, so the server has this session even before its summary is read.
    private(set) var created = false
    /// The summary lookup the last accepted message started.
    @ObservationIgnored private(set) var summaryLookup: Task<Void, Never>?
    var metadata: CloudChatSummary? { lookup(key) }
    private let cache: any AppCache
    /// For the few reads that only the open session makes, such as who wrote a message.
    let transport: any ShellTransport
    private let lookup: (ChatCacheKey) -> CloudChatSummary?
    private let findSummary: @MainActor (ChatCacheKey) async -> Void
    private let now: () -> Date

    /// `findSummary` rereads the workspace's sessions, for a session started here that the server has just created.
    init(key: ChatCacheKey, cache: any AppCache, transport: any ShellTransport,
         metadata: @escaping (ChatCacheKey) -> CloudChatSummary?,
         findSummary: (@MainActor (ChatCacheKey) async -> Void)? = nil,
         bridge: WorkspaceBridge? = nil, now: @escaping () -> Date = Date.init, uuid: @escaping () -> UUID = UUID.init) {
        self.key = key
        context = SessionContextReadings(chat: key.chatID)
        self.cache = cache
        composer = ComposerModel(key: key, files: cache.attachments, bridge: bridge, now: now)
        self.transport = transport
        lookup = metadata
        self.findSummary = findSummary ?? { _ in }
        self.now = now
        sender = ChatSender(key: key, transport: transport, journal: cache, now: now, uuid: uuid)
        asks = LiveAskConnection(transport: transport, now: now, uuid: uuid)
        sender.edited = { [weak self] id, before, after in
            self?.planDecisions.edited(id, from: before, to: after)
        }
        sender.stopOpening = { [weak self] in
            guard let self else { return nil }
            let shown = isVisible ? shownRows() : nil
            return SessionStopLines.latest(shown ?? transcript.value?.read.snapshot ?? openingRows)
        }
        sender.confirmScheduled = { [weak self] turn, timed in
            guard let self else { return false }
            if self.metadata == nil { await self.findSummary(self.key) }
            let before = transcript.ended
            await open(fresh: true)
            guard transcript.ended > before, !transcript.failed, !requestedOlder,
                  let snapshot = transcript.value?.read.snapshot, snapshot.revision >= wantedRevision else { return nil }
            guard let latest = SessionTroubleTurn(snapshot), latest.id == turn, !latest.wentOn else { return false }
            let ready = timed ? latest.isLimited : latest.manualCompact?.status == "completed"
            return ready && self.metadata?.isClosed != true && sender.stopOpening()?.id == turn
        }
        sender.stopSteer = { [weak self] opening in
            guard let self else { return nil }
            let shown = isVisible ? shownRows() : nil
            return SessionStopLines.latestSteer(shown ?? transcript.value?.read.snapshot ?? openingRows, into: opening)
        }
        sender.refreshStopOpening = { [weak self] tapped in
            guard let self else { return .unavailable }
            if isVisible, sender.stopOpening() != nil { return .current }
            if self.metadata == nil { await self.findSummary(key) }
            // Home can still have the end of the turn the person last saw. A read in flight can be just as old.
            let before = transcript.ended
            await open(fresh: true)
            guard transcript.ended > before, !transcript.failed, !requestedOlder,
                  let history = transcript.value?.read.snapshot, history.revision >= wantedRevision,
                  let opening = SessionStopLines.latest(history) else {
                return .unavailable
            }
            let latest = SessionStopLines.latestSteer(history, into: opening.id) ?? opening.id
            let started = history.rows.values.first { $0.msgId == latest }?.createdAt
                ?? history.turnOpenings.values.first { $0.msgId == opening.id }?.createdAt
            if let started, started > tapped { return .newer }
            return .current
        }
        sender.accepted = { [weak self] receipt in
            guard let self else { return }
            if let id = sender.newest { planDecisions.accepted(id) }
            // The queue keeps the words shown in the bubble separately from the request's instructions and files.
            let first = receipt?.id == sender.newest && receipt?.sequence == "1" ? receipt?.text : nil
            summaryLookup = Task { await self.accepted(first: first) }
        }
        composer.mirrored = { [weak self] words, _ in
            guard let self else { return }
            if draft != words { draft = words } else { drafted(words, hasFiles) }
        }
        composer.usesExactRequestSize = { [weak sender] in sender?.usesExactRequestSize == true }
        composer.sender = sender
        sender.composer = composer
        sender.chatAgent = { [weak self] in self?.field("agentId") }
        composer.record = { [weak sender] in try await sender?.keepUpload($0) }
        sender.resumeUpload = { [weak self] in await self?.resume($0) }
        composer.wake = { _ = try await transport.startWorkspace(key.workspace) }
        composer.diskFull = { [weak self] handedOver in
            self?.screen?.desk.couldNotSave { [weak self] in
                if let handedOver, self?.composer.items.contains(where: { $0.id == handedOver }) != true { return }
                self?.screen?.send()
            }
        }
    }

    /// A message was accepted. In a session started here, the first one creates it on the server: read it from the
    /// workspace's sessions, then its history if it is on screen.
    func accepted(first: String? = nil) async {
        created = true
        if let first, metadata?.chat.title == nil, let title = ChatNaming.title(first) {
            await findSummary(key)
            await nameFirst(title)
            if isVisible, metadata != nil, transcript.value == nil { await open() }
        } else {
            await lookUpSummary()
        }
    }

    /// Reads the summary of a session made here, then its history if it is on screen.
    func lookUpSummary() async {
        guard metadata == nil else { return }
        await findSummary(key)
        if isVisible, metadata != nil, transcript.value == nil { await open() }
    }

    /// What this chat last ran with, from its summary.
    var lastRun: AgentChoice? {
        guard let agent = savedAgent else { return nil }
        // A first send can pin the agent before the summary names it. Its old model need not belong to that agent.
        guard field("agentId") != nil else { return AgentChoice(agent: agent, model: "", permissionMode: "") }
        return AgentChoice(agent: agent, model: field("model") ?? "", effort: field("effort"),
                           permissionMode: field("permissionMode") ?? "")
    }

    /// The agent the chat started with. The server refuses a message for another agent in the same chat.
    var savedAgent: String? {
        if let agent = field("agentId") { return agent }
        if let agent = sender.firstAgent {
            if created || sender.newest != nil || sender.queue.delivered != nil { return agent.rawValue }
            // A first post reserves the agent while it can still arrive. A refusal leaves the chat free to choose.
            if let first = sender.queue.entries.first,
               first.state != .notSent || first.spent || first.reason == ChatSendQueue.notReceived { return agent.rawValue }
        }
        return composer.waiting?.agent.rawValue ?? sender.queue.upload?.agent.rawValue
    }

    private func field(_ key: String) -> String? {
        guard case .string(let value) = metadata?.fields[key], !value.isEmpty else { return nil }
        return value
    }

    /// Normal must cancel a previous Fast run, even on a model which has no speed control.
    func sending(_ choice: AgentChoice?) -> SendOptions? {
        guard let choice, var send = SendOptions(choice) else { return nil }
        if send.speed == nil, sender.deliveredChoice?.speed == .fast || field("speed") == "fast" || metadata?.fields["fast"] == .bool(true) {
            send.speed = .off
        }
        return send
    }

    func sendOptions(_ read: AgentOptionsRead?) -> SendOptions? {
        guard picked != nil || savedAgent != nil else { return nil }
        guard case .options(let options) = read else {
            if let picked, savedAgent == nil || savedAgent == picked.agent { return sending(picked) }
            var choice = lastRun
            choice?.permissionMode = ""
            return sending(choice)
        }
        guard !options.offeredAgents.isEmpty else { return nil }
        return sending(options.requested(picked ?? lastRun, keeping: savedAgent))
    }

    var nextChatChoice: AgentChoice? {
        var choice = picked ?? lastRun
        choice?.speed = nil
        return choice
    }

    func open(older: Bool = false, fresh: Bool = false) async {
        // Share reads in the same direction. A retry during paging needs the cache as it stands after the page.
        while transcript.loading, requestedOlder != older { await transcript.waitForLoad() }
        guard !Task.isCancelled, let summary = metadata else { return }
        if !transcript.loading { requestedOlder = older }
        let fetch: @MainActor () async throws -> TranscriptPage = {
            let base = try await self.cache.read(self.key)
            // Reconcile the durable queue handoff before even cached history can offer the written plan.
            if self.transcript.value == nil, let sent = try? await NewChatPlan.committed(from: self.key, cache: self.cache) {
                try Task.checkCancellation()
                for id in sent.keys where !self.planDecisions.closed(id) {
                    self.planDecisions.keep(.handedOff, for: id)
                }
            }
            try Task.checkCancellation()
            if self.transcript.value == nil {
                self.needsHistory = base.snapshot?.rows.isEmpty != false
                if !self.needsHistory {
                    self.openingRows = base.snapshot
                    self.transcript.retain(await TranscriptPage.reading(base))
                    self.openingRows = nil
                }
            }
            let next: ChatCacheRead
            do {
                next = try await TranscriptReader(transport: self.transport, cache: self.cache)
                    .read(base, count: summary.historyCache?.messageCount, older: older)
            } catch let refusal as CloudRefusal where refusal.status == 404 && refusal.code == "chat_not_found" {
                if !Task.isCancelled { self.missing() }
                throw refusal
            }
            if !older { self.readAt = self.now() }
            if let held = self.transcript.value, held.read.generation == next.generation,
               held.read.snapshot == next.snapshot { return held }
            let page = await TranscriptPage.reading(next)
            // Compact can finish after the sheet closes, when only the history is listening.
            if !older, let before = self.transcript.value, let previous = before.read.snapshot,
               let end = page.lastCompaction, end.index >= previous.messageCount || end.index == before.compacting {
                self.context.compacted(end.call)
            }
            return page
        }
        if fresh { await transcript.reload(fetch) } else { await transcript.load(fetch) }
        if !older { missedLatest = transcript.missed }
        await sender.chatRead(toItsEnd: !older && !missedLatest)
    }

    /// A notice names a committed history revision. Notices that arrive during a read raise the target of the one
    /// follow-up read instead of starting their own.
    /// Back on screen: catch up only if a change was announced while hidden.
    func shown() async {
        isVisible = true
        await noticed(revision: wantedRevision)
    }

    func noticed(revision: Int) async {
        wantedRevision = max(wantedRevision, revision)
        guard isVisible, !catchingUp else { return }
        catchingUp = true
        defer { catchingUp = false }
        // Never read yet: a session started here, or one whose first read hasn't finished.
        if transcript.value == nil, wantedRevision > 0 {
            if metadata == nil {
                await findSummary(key)
                // Left while looking: the next time it is shown reads it.
                guard isVisible else { return }
            }
            await open()
        }
        while let held = transcript.value?.read.snapshot?.revision, held < wantedRevision, !Task.isCancelled {
            await open()
            guard let reached = transcript.value?.read.snapshot?.revision, reached > held else { return }
        }
    }

    /// A turn summary records the model but not the speed. Find the opening receipt and
    /// read only its payload, since other messages can contain large files.
    func speedOfMessage(_ id: String) async -> CloudPromptSpeed? {
        var receipt = queue.value?.everyoneInChat.first { $0.receipt.userMessageId == id }?.receipt
        var after = queue.value?.nextAfter ?? "0"
        for _ in 0..<100 {
            if receipt != nil { break }
            let query = CloudPromptListQuery(chatId: key.chatID, after: after, includePayload: .omitted)
            guard !Task.isCancelled, let page = try? await transport.prompts(key, query: query) else { return nil }
            receipt = page.items.first { $0.receipt.userMessageId == id }?.receipt
            guard let next = page.nextAfter, next != after else { break }
            after = next
        }
        guard let receipt, let place = Int64(receipt.sequence), place > 0 else { return nil }
        let query = CloudPromptListQuery(chatId: key.chatID, after: String(place - 1), limit: 1)
        guard let page = try? await transport.prompts(key, query: query), let item = page.items.first,
              item.receipt == receipt, item.payload?.userMessageId == id,
              case .known(let speed) = item.payload?.speed else { return nil }
        return speed
    }

    func loadQueue(next: Bool = false) async {
        let prior = next ? queue.value : nil
        if next && prior?.nextAfter == nil { return }
        await queue.load { [sender, key] in
            let query = CloudPromptListQuery(chatId: key.chatID, after: prior?.nextAfter ?? "0", includePayload: .omitted)
            let page = try await sender.prompts(query)
            guard page.items.allSatisfy({ $0.receipt.workspaceId == key.workspace.workspaceID && $0.receipt.chatId == key.chatID }) else {
                throw ShellError.mismatchedOwner
            }
            guard var pages = prior else { return CloudChatPromptPages(page) }
            try pages.append(page)
            return pages
        }
    }

    func invalidate(keepingDraft: Bool = false) {
        openingRows = nil
        transcript.invalidate()
        queue.invalidate()
        picked = nil
        composer.invalidate(keepingDraft: keepingDraft)
        isVisible = false
        wantedRevision = 0
        sender.invalidate()
        asks.invalidate()
    }
}

@MainActor
final class ChatRegistry {
    private struct WeakStore {
        weak var store: ChatStore?
    }

    private let cache: any AppCache
    private let now: () -> Date
    private let capacity: Int
    private let owner: OrganizationKey
    private let transport: any ShellTransport
    private let metadata: (ChatCacheKey) -> CloudChatSummary?
    private let findSummary: @MainActor (ChatCacheKey) async -> Void
    private let drafts: UnsentDrafts
    var nameFirst: (ChatCacheKey, String) async -> Void = { _, _ in }
    var chatMissing: (ChatCacheKey) -> Void = { _ in }
    private var recovery: Task<Void, Never>?
    private var newDrafts: [ChatCacheKey.Workspace: NewChatDraft] = [:]

    func newDraft(in workspace: ChatCacheKey.Workspace) -> NewChatDraft {
        if let draft = newDrafts[workspace] { return draft }
        let draft = NewChatDraft(workspace: workspace, cache: cache)
        guard valid, owner.workspace(workspace.workspaceID) == workspace else {
            draft.invalidate()
            return draft
        }
        while newDrafts.count >= capacity, let idle = newDrafts.first(where: { $0.value.canEvict }) {
            newDrafts.removeValue(forKey: idle.key)?.invalidate()
        }
        newDrafts[workspace] = draft
        return draft
    }

    /// An earlier version or a deleted chat can leave an unsent first message outside the server list.
    func earlierDraft(in workspace: ChatCacheKey.Workspace, excluding listed: Set<String>) async -> ChatCacheKey? {
        await recovery?.value
        guard valid, owner.workspace(workspace.workspaceID) == workspace,
              let id = drafts.unlisted(in: workspace.workspaceID, listed: listed) else { return nil }
        return ChatCacheKey(workspace: workspace, chatID: id)
    }

    private var recent: [ChatStore] = []
    private var entries: [ChatCacheKey: WeakStore] = [:]
    let allowances = ChatAllowances()
    var mayDispatch: @MainActor (ChatCacheKey.Workspace) -> Bool = { _ in true }
    var mayAllow: @MainActor (ChatCacheKey) -> Bool = { _ in true }
    private var live: [ChatCacheKey: AccountStreamLiveState] = [:]
    /// `live` as last known, kept for a workspace the stream doesn't speak for now.
    private var lastLive: [ChatCacheKey: AccountStreamLiveState] = [:]
    /// Where you left each chat in this launch, kept past its store: a chat opened again after many others still
    /// starts where you left it.
    private var places: [ChatCacheKey: (id: String, top: CGFloat?)] = [:]
    /// The chat each workspace last showed this account on this phone, the newest last. `settings` keeps it past this
    /// launch: iOS ends an app in the background when it needs its memory, and you would come back to another chat.
    private var lastChats: [String]
    private let selectionOwner: String
    private let settings: UserDefaults?
    static let lastChatsKey = "session.lastChats"
    var savedQueue: (ChatSender) -> Void = { _ in }
    /// Whether the account stream proves a workspace's live states now; nothing without one.
    var provesLive: @MainActor (String) -> Bool = { _ in false }
    /// Whether a workspace's machine was seen stopped after the stream last spoke for it.
    var machineStopped: @MainActor (String) -> Bool = { _ in false }
    let connection: HomeConnection
    var online: Bool { connection.online }
    private var valid = true
    private let began: Date
    /// The live connection of each workspace, for requests and for its news.
    let bridges: WorkspaceBridges

    init(owner: OrganizationKey, cache: any AppCache, transport: any ShellTransport,
         metadata: @escaping (ChatCacheKey) -> CloudChatSummary?,
         findSummary: (@MainActor (ChatCacheKey) async -> Void)? = nil, drafts: UnsentDrafts? = nil,
         capacity: Int = 12, now: @escaping () -> Date = Date.init, connection: HomeConnection = HomeConnection(),
         settings: UserDefaults? = nil) {
        self.connection = connection
        self.settings = settings
        // Older entries have only "workspace/chat". No account can claim them.
        selectionOwner = [owner.account.environment, owner.account.accountID, owner.organizationID]
            .map { Data($0.utf8).base64EncodedString() }.joined(separator: ".") + "/"
        lastChats = settings?.stringArray(forKey: Self.lastChatsKey) ?? []
        self.drafts = drafts ?? UnsentDrafts()
        self.owner = owner
        self.now = now
        self.transport = transport
        self.metadata = metadata
        self.findSummary = findSummary ?? { _ in }
        self.cache = cache
        self.capacity = max(1, capacity)
        began = now()
        bridges = WorkspaceBridges { try await transport.openBridge($0) }
        allowances.mayUse = { [weak self] key in
            guard let self, valid, online, owner.workspace(key.workspace.workspaceID) == key.workspace else { return false }
            return mayAllow(key)
        }
    }

    func store(for key: ChatCacheKey) -> ChatStore? {
        guard valid, owner.workspace(key.workspace.workspaceID) == key.workspace, !drafts.isDeleted(key) else { return nil }
        entries = entries.filter { $0.value.store != nil }
        // Open windows may still own a store beyond the strong retention limit.
        let store = entries[key]?.store ?? made(key)
        if store.sender.live != live[key] { store.sender.live = live[key] }
        if store.sender.pathOnline != online { store.sender.pathOnline = online }
        recent.removeAll { $0 === store }
        recent.append(store)
        // A send waiting for its files, a reset or a login still needs its store.
        while recent.count > capacity, let oldest = recent.firstIndex(where: {
            $0 !== store && !$0.composer.isLeaving && !$0.sender.keepsStore
        }) {
            recent.remove(at: oldest)
        }
        entries[key] = WeakStore(store: store)
        return store
    }

    private func made(_ key: ChatCacheKey) -> ChatStore {
        let store = ChatStore(key: key, cache: cache, transport: transport, metadata: metadata, findSummary: findSummary,
                              bridge: bridges[key.workspace], now: now)
        store.nameFirst = { [weak self] title in await self?.nameFirst(key, title) }
        store.missing = { [weak self] in self?.chatMissing(key) }
        store.place = places[key]?.id
        store.asks.allowances = allowances
        store.placeTop = places[key]?.top
        store.composer.adopt(drafts.text(key))
        // A store whose access ended, or one this registry no longer holds, keeps nothing.
        store.drafted = { [weak self, weak store] text, files in
            guard let self, self.valid, let store, self.entries[key]?.store === store else { return }
            self.drafts.keep(text, files: files, for: key)
        }
        store.sender.savedQueue = { [weak self, weak store] sender in
            guard let self, valid, let store, entries[key]?.store === store else { return }
            savedQueue(sender)
        }
        store.sender.lastLive = lastLive[key]
        store.sender.inChat = { [weak store] id in
            store?.transcript.value?.read.snapshot.map { $0.rows.values.contains { $0.msgId == id } }
        }
        store.keepsPlace = { [weak self, weak store] place, top in
            guard let self, self.valid, let store, self.entries[key]?.store === store else { return }
            self.places[key] = place.map { ($0, top) }
        }
        store.sender.liveProven = { [weak self] in self?.provesLive(key.workspace.workspaceID) ?? false }
        store.sender.mayDispatch = { [weak self] in self?.mayDispatch(key.workspace) == true }
        store.sender.finishFirstUpload = { [weak store, weak drafts] upload in
            guard let store, let drafts else { return false }
            return await store.finishFirstUpload(upload, drafts: drafts)
        }
        store.sender.pausesAfterError = true
        store.sender.machineStopped = { [weak self] in self?.machineStopped(key.workspace.workspaceID) ?? false }
        return store
    }

    func shown(_ key: ChatCacheKey) {
        guard valid, owner.workspace(key.workspace.workspaceID) == key.workspace, lastShown(in: key.workspace) != key.chatID else { return }
        let id = mark(key.workspace.workspaceID)
        lastChats = lastChats.filter { !$0.hasPrefix(id) }.suffix(127) + [id + key.chatID]
        settings?.set(lastChats, forKey: Self.lastChatsKey)
    }

    func lastShown(in workspace: ChatCacheKey.Workspace) -> String? {
        guard owner.workspace(workspace.workspaceID) == workspace else { return nil }
        let id = mark(workspace.workspaceID)
        return lastChats.last { $0.hasPrefix(id) }.map { String($0.dropFirst(id.count)) }
    }

    private func mark(_ workspaceID: String) -> String { selectionOwner + workspaceID.lowercased() + "/" }

    /// The chats of a workspace whose agent waits for you.
    func waiting(in workspace: ChatCacheKey.Workspace) -> Set<String> {
        Set(live.filter { $0.key.workspace == workspace && $0.value == .waiting }.map(\.key.chatID))
    }

    /// A store that is already open, for change notices. Never creates one.
    func existing(_ key: ChatCacheKey) -> ChatStore? {
        guard valid else { return nil }
        return entries[key]?.store
    }

    /// The live turn state of every open chat, so a queue sends only when its chat is free.
    func setLive(_ snapshot: [String: [String: AccountStreamLiveState]], workspaceID: (String) -> String?) {
        guard valid else { return }
        var states: [ChatCacheKey: AccountStreamLiveState] = [:], known: Set<ChatCacheKey.Workspace> = []
        for (workspace, chats) in snapshot {
            guard let id = workspaceID(workspace) else { continue }
            known.insert(owner.workspace(id))
            for (chat, state) in chats { states[ChatCacheKey(workspace: owner.workspace(id), chatID: chat)] = state }
        }
        live = states.filter { $0.value != .idle }
        lastLive = lastLive.filter { !known.contains($0.key.workspace) }.merging(live) { $1 }
        for (key, entry) in entries {
            guard let sender = entry.store?.sender else { continue }
            if known.contains(key.workspace), sender.lastLive != live[key] { sender.lastLive = live[key] }
            if sender.live != live[key] { sender.live = live[key] }
            if known.contains(key.workspace), live[key] == nil { sender.confirmedIdle() }
        }
    }

    /// Reads the messages started in earlier launches, and puts them in the chats opened meanwhile.
    func restoreDrafts() async {
        await drafts.restore()
        guard valid else { return }
        for (key, entry) in entries {
            guard let store = entry.store, store.draft.isEmpty else { continue }
            store.composer.adopt(drafts.text(key))
        }
        // Files wait beside the words. What no message needs any more, an earlier launch left behind.
        for (key, draft) in (try? await cache.attachments.drafts(of: owner.account)) ?? [:] {
            guard valid, owner.workspace(key.workspace.workspaceID) == key.workspace, entries[key]?.store == nil,
                  !drafts.isDeleted(key) else { continue }
            let plain = drafts.text(key)
            drafts.keep(plain.isEmpty ? draft.text.copied : plain, files: !draft.items.isEmpty, for: key)
        }
        // Keep the local sources of queued quotes and reviews for the next edit.
        var kept = Set<String>()
        guard let chats = try? await cache.chatsWithSends(owner.account) else { return }
        for chat in chats {
            guard let queue = try? await cache.sendQueue(chat) else { return }
            if let upload = queue.upload { kept.formUnion(upload.items.compactMap(\.file)) }
            kept.formUnion(await Self.sourceIDs(queue))
        }
        try? await cache.attachments.sweep(owner.account, keeping: kept, before: began)
    }

    @concurrent nonisolated static func sourceIDs(_ queue: ChatSendQueue) async -> Set<String> {
        var ids = Set<String>()
        for entry in queue.entries where !entry.attachments.isEmpty {
            if let upload = entry.upload { ids.formUnion(upload.items.compactMap(\.file)) }
            guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody) else { continue }
            for item in ComposerMessage.recover(request).items where item.kind == .quote || item.kind == .comment {
                ids.insert(item.id)
            }
        }
        return ids
    }

    /// Chats with messages saved from an earlier launch keep going without being opened.
    func resumeSaved() async {
        guard valid, let keys = try? await cache.chatsWithSends(owner.account) else { return }
        let copy = SavedCopy(journal: cache, owner: owner)
        let grouped = Dictionary(grouping: keys, by: \.workspace)
        for workspace in Set(grouped.keys).union(drafts.workspaces.map { owner.workspace($0) }) {
            let chats = grouped[workspace] ?? []
            guard valid, owner.workspace(workspace.workspaceID) == workspace else { continue }
            // Home resumes sends before the workspace opens. Even its last saved list may have no survivors.
            let saved: CloudChatListResult?
            do { saved = try await copy.savedList(workspace.workspaceID) } catch { continue }
            guard valid else { return }
            if let saved, !saved.chatDeletions.isEmpty {
                let local = drafts.chatIDs(in: workspace.workspaceID).union(chats.map(\.chatID))
                let gone = local.intersection(saved.chatDeletions).filter {
                    !drafts.isDeleted(ChatCacheKey(workspace: workspace, chatID: $0))
                }
                if !gone.isEmpty { await deleted(gone, in: workspace, list: saved).value }
            }
            for key in chats { await store(for: key)?.sender.load() }
        }
    }

    /// Stop delivery synchronously. Keep the old stores until their last saves reach disk, and serialize moves
    /// so two deletions in one workspace can share the same new field.
    func deleted(_ ids: Set<String>, in workspace: ChatCacheKey.Workspace, list: CloudChatListResult) -> Task<Void, Never> {
        let old = entries.compactMap { key, entry in
            key.workspace == workspace && ids.contains(key.chatID) ? entry.store : nil
        }
        // Invalidation clears the sender's edit ID. The field still holds the unsaved change at this point.
        var edits: [ChatCacheKey: ComposerModel.QueuedEdit] = [:]
        for store in old {
            if let id = store.sender.editing, store.composer.isChanging {
                edits[store.key] = .init(id: id, text: store.composer.text, items: store.composer.items)
            }
        }
        let target = drafts.reserve(in: workspace, list: list)
        invalidate(workspace: workspace, chatIDs: ids)
        let previous = recovery
        let task = Task {
            await previous?.value
            defer { drafts.finished(target) }
            for store in old {
                await store.sender.savesSettled()
                await store.composer.settled()
            }
            guard valid, await drafts.restore(), let queues = try? await cache.chatsWithSends(owner.account) else { return }
            let queued = queues.filter { $0.workspace == workspace }.map(\.chatID)
            let pending = drafts.chatIDs(in: workspace.workspaceID).union(queued).union(old.map { $0.key.chatID })
            for id in ids.intersection(pending).sorted() {
                let key = ChatCacheKey(workspace: workspace, chatID: id)
                guard valid, drafts.isDeleted(key) else { return }
                let composer = old.first { $0.key == key }?.composer
                try? await recover(key, composer: composer, edit: edits[key], into: target)
            }
            await drafts.settled()
        }
        recovery = task
        return task
    }

    private func recover(_ key: ChatCacheKey, composer: ComposerModel?, edit: ComposerModel.QueuedEdit?,
                         into target: ChatCacheKey) async throws {
        let queue = try await cache.sendQueue(key)
        let saved = try await cache.attachments.draft(key)
        var field = composer?.lastDraft ?? saved ?? ComposerDraft(text: ComposerText(drafts.text(key)), changedAt: now())
        var edit = edit
        if let upload = composer?.removedSend?.upload ?? queue.upload {
            if case .queued(let id, _) = upload.target {
                if edit == nil { edit = .init(id: id, text: upload.text, items: upload.items) }
            } else {
                field = composer?.removedSend?.rest ?? field
                // A sent edit had a separate draft. A regular send usually still stands at the
                // front of the field, unless the person replaced those words during the upload.
                let separate: Bool = if case .sent = upload.target { true } else { field.text.behind(upload.text) == nil }
                if separate, !upload.text.isBlank {
                    field.text = field.text.isBlank ? upload.text : ComposerText(upload.text.parts + [.words("\n\n")] + field.text.parts)
                }
                let sent = Set(upload.items.map(\.id))
                field.items = upload.items + field.items.filter { !sent.contains($0.id) }
            }
        }
        let waiting = queue.entries.filter { !$0.wasStopped }
        if !waiting.isEmpty || !field.isEmpty {
            guard let store = store(for: target) else { return }
            try await store.composer.recover(waiting, edit: edit, field: field, from: key)
        }
        // The new field is durable before either original is removed.
        guard valid, drafts.isDeleted(key) else { return }
        if !queue.holdsNothing { try await cache.save(ChatSendQueue(), for: key) }
        if saved != nil { try await cache.attachments.save(ComposerDraft(changedAt: now()), for: key) }
        drafts.keep("", files: false, for: key)
    }

    func writeAccessReturned() {
        for entry in entries.values { entry.store?.sender.writeAccessReturned() }
    }

    /// Back in the foreground: try what waits once more.
    func nudge() {
        for entry in entries.values {
            guard let sender = entry.store?.sender else { continue }
            Task {
                await sender.composer?.foreground()
                await sender.connectivityReturned()
            }
        }
    }

    /// The stream was away, so no receipt told the other open chats what became of their messages.
    func resynced(besides shown: ChatStore?) {
        for entry in entries.values {
            guard let store = entry.store, store !== shown else { continue }
            Task { await store.sender.receiptsChanged() }
        }
    }

    func connectivity(online: Bool) {
        connection.network(online: online)
        for entry in entries.values {
            guard let sender = entry.store?.sender else { continue }
            sender.pathOnline = online
            if online { Task { await sender.connectivityReturned() } }
        }
    }

    /// Ids match in any letter case: the account stream names workspaces in lowercase.
    func invalidate(workspace: ChatCacheKey.Workspace, chatIDs: Set<String>? = nil) {
        let id = workspace.workspaceID.lowercased()
        func matches(_ key: ChatCacheKey) -> Bool {
            key.workspace.account == workspace.account && key.workspace.workspaceID.lowercased() == id
                && (chatIDs?.contains(key.chatID) ?? true)
        }
        for (key, entry) in entries where matches(key) { entry.store?.invalidate(keepingDraft: chatIDs != nil) }
        entries = entries.filter { !matches($0.key) }
        recent.removeAll { matches($0.key) }
        live = live.filter { !matches($0.key) }
        lastLive = lastLive.filter { !matches($0.key) }
        places = places.filter { !matches($0.key) }
        if let chatIDs {
            for chatID in chatIDs { allowances.forget(ChatCacheKey(workspace: workspace, chatID: chatID)) }
        } else {
            allowances.forget(workspace)
        }
        let prefix = mark(id)
        lastChats.removeAll { $0.hasPrefix(prefix) && (chatIDs?.contains(String($0.dropFirst(prefix.count))) ?? true) }
        settings?.set(lastChats, forKey: Self.lastChatsKey)
        guard chatIDs == nil else { return }
        for key in newDrafts.keys where key.workspaceID.lowercased() == id {
            newDrafts.removeValue(forKey: key)?.invalidate()
        }
        drafts.forget(id)
        bridges.close { $0.account == workspace.account && $0.workspaceID.lowercased() == id }
    }

    func invalidate() {
        valid = false
        for draft in newDrafts.values { draft.invalidate() }
        newDrafts.removeAll()
        for entry in entries.values { entry.store?.invalidate() }
        entries.removeAll()
        recent.removeAll()
        live.removeAll()
        places.removeAll()
        allowances.forgetAll()
        bridges.close()
    }
}
