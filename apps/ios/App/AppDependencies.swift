import Foundation
import Observation
import ZerosCore

nonisolated struct OrganizationKey: Codable, Hashable, Sendable {
    let account: ChatCacheKey.Account
    let organizationID: String

    func workspace(_ id: String) -> ChatCacheKey.Workspace {
        .init(account: account, organizationID: organizationID, workspaceID: id)
    }
}

nonisolated enum Route: Hashable, Codable {
    case createWorkspace(OrganizationKey)
    /// A new workspace's session while the workspace is made (Decision 8).
    case creating(OrganizationKey)
    case starting(OrganizationKey, String)
    case workspace(ChatCacheKey.Workspace)
    case chat(ChatCacheKey)
}

protocol ShellTransport: RepositoryIconReads, SessionTroubleRequests, WorkspaceActions, ComposerRequests, SessionSenderReads {
    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange>
    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult>
    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse
    func repositories(_ owner: OrganizationKey) async throws -> RepositoryListing
    func identity(for account: ChatCacheKey.Account) async throws -> CloudMeResponse
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse
    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult>
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) async throws -> CloudPromptListResponse
    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) async throws -> CloudPromptStopOutcome
    /// The agents, models and modes a send to this workspace may name; nil from a server without the route.
    func agentOptions(_ key: ChatCacheKey.Workspace) async throws -> CloudAgentOptions?
    /// A repository's branches, read as the organization's cloud GitHub connection.
    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch]
    /// Creates a cloud workspace. The same key answers with the workspace a lost earlier try already made.
    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply
    func createWorkspace(_ owner: OrganizationKey, intent: CloudCreateIntent,
                         beforePost: @Sendable () throws -> Void) async throws -> CloudWorkspaceCreateReply
    /// Opens the workspace's bridge for live questions and approvals, without waking it.
    func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket
}

/// Reading scripts in tests that never create a workspace or show a repository's icon. `@concurrent`, because an actor
/// that takes one of these from here crashes as it is called when Xcode 27.0 built it.
extension ShellTransport {
    @concurrent nonisolated func createWorkspace(_ owner: OrganizationKey, intent: CloudCreateIntent,
                                                 beforePost: @Sendable () throws -> Void) async throws -> CloudWorkspaceCreateReply {
        guard let request = intent.request, let key = intent.key else { throw ShellError.mismatchedOwner }
        try beforePost()
        return try await createWorkspace(owner, request, key: key)
    }

    @concurrent nonisolated func repositoryIcons(_ owner: OrganizationKey) async throws -> RepositoryIconList {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func accountPicture(_ account: String) async throws -> RepositoryPicture? { throw ShellError.missingFixture }

    @concurrent nonisolated func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        throw ShellError.missingFixture
    }

    @concurrent nonisolated func openBridge(_ key: ChatCacheKey.Workspace) async throws -> any BridgeSocket {
        throw ShellError.missingFixture
    }
}

@MainActor
struct AppDependencies {
    let session: SessionStore

    init(transport: any ShellTransport, credentials: @escaping () -> ChatCacheKey.Account,
         cache: any AppCache, now: @escaping () -> Date, uuid: @escaping () -> UUID) {
        session = SessionStore(transport: transport, credentials: credentials, cache: cache, now: now, uuid: uuid)
    }

    private init(native: NativeAccount, cache: any AppCache) {
        session = SessionStore(native: native, cache: cache)
    }

    static func configured() -> Self {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-scripted-sign-in") {
            let disabled = ProcessInfo.processInfo.arguments.contains("-scripted-client-disabled")
            return Self(native: .scripted(clientDisabled: disabled), cache: GRDBChatCache.inMemory())
        }
        if ProcessInfo.processInfo.arguments.contains("-fixture-account") { return .fixture() }
        if let server = TestServer.current {
            let cache = TestServer.savedCopies()
            return Self(native: .testServer(server, cache: cache), cache: cache)
        }
        #endif
        #if ZEROS_NATIVE_SIGN_IN
        let bundle = Bundle.main
        if let channel = AppChannel(rawValue: bundle.bundleIdentifier ?? ""),
           let id = bundle.object(forInfoDictionaryKey: "ZerosWorkOSClientID") as? String, id.hasPrefix("client_"),
           let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
           let group = bundle.object(forInfoDictionaryKey: "ZerosAuthAccessGroup") as? String,
           group.hasSuffix("." + channel.rawValue + ".shared") {
            let config = NativeAuthConfig(channel: channel, version: version, clientID: id)
            let cache = GRDBChatCache(shared: SharedInbox(channel: channel, suggestions: ShareSuggestions()))
            let native = NativeAccount(config: config, liveReads: true) { signedOut in
                AuthSession(config: config, accessGroup: group, cache: cache,
                            savedIdentity: { account in await SavedIdentity.read(cache, account) }, signedOut: signedOut)
            }
            return Self(native: native, cache: cache)
        }
        #endif
        return Self(native: NativeAccount(config: nil) { _ in nil }, cache: GRDBChatCache())
    }

    #if DEBUG
    static func fixture() -> Self {
        prepareSessionPaste()
        var counter: UInt32 = 0
        let inbox = ProcessInfo.processInfo.arguments.contains("-fixture-share")
            ? Bundle.main.bundleIdentifier.flatMap(AppChannel.init(rawValue:)).flatMap { SharedInbox(channel: $0) } : nil
        let cache = FixtureTransport.openingCache == nil ? GRDBChatCache.inMemory(shared: inbox) : GRDBChatCache(shared: inbox)
        let fixture = FixtureTransport()
        let sample = SessionSample.chosen
        let transport: any ShellTransport
        if FixtureTransport.shareProbe == nil, let probe = TransferProbe() {
            transport = CreationReplies(fixture, probe: probe)
        } else if ProcessInfo.processInfo.arguments.contains("-fixture-new-provider-gone") {
            transport = CreationReplies(fixture, removeOnCreate: true)
        } else {
            transport = OfflineLaunchTransport.enabled
                ? OfflineLaunchTransport(saving: fixture, into: cache)
                : sample.map { SessionSampleTransport($0, base: fixture) } ?? fixture
        }
        return Self(transport: transport, credentials: { FixtureTransport.account },
                    cache: FixtureTransport.changeCount ? GRDBChatCache() : cache, now: { Date(timeIntervalSince1970: 0) }, uuid: {
                        counter += 1
                        return UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                                           UInt8(truncatingIfNeeded: counter >> 24), UInt8(truncatingIfNeeded: counter >> 16),
                                           UInt8(truncatingIfNeeded: counter >> 8), UInt8(truncatingIfNeeded: counter)))
                    })
    }
    #endif
}

@MainActor @Observable
final class SessionStore {
    let entries = AppEntries()
    private enum Credentials {
        case fixture(any ShellTransport, () -> ChatCacheKey.Account)
        case native(NativeAccount)
    }
    private let credentials: Credentials
    var native: NativeAccount? {
        if case .native(let account) = credentials { return account }
        return nil
    }
    private let cache: any AppCache
    private let now: () -> Date
    private let uuid: () -> UUID
    private var account: ChatCacheKey.Account?
    @ObservationIgnored private var choices: [OrganizationKey: ChatAllowances.Choices] = [:]
    /// The signed-in account's View menu, shared by its organizations.
    private var views: ViewPreferences?
    private(set) var identity = Resource<CloudMeResponse>()
    private(set) var scope: OrganizationStores?
    var organizations: [CloudOrganizationSummary] { identity.value?.organizations ?? [] }
    /// The account's name, or its email before the server knows a name.
    var accountName: String {
        guard let user = identity.value?.user else { return native?.deletion?.email ?? "" }
        return user.displayName ?? user.email
    }

    /// What the app shows.
    enum Place: Equatable {
        case opening, welcome, outdated, home, noOrganization, failed
        /// The organization you were in, by name.
        case removed(String)
        case deletion(AccountDeletion)
    }

    var place: Place {
        switch native?.phase {
        case .restoring: return .opening
        case .upgradeRequired: return .outdated
        case .deletionScheduled(let deletion): return .deletion(deletion)
        case .unavailable, .serverDisabled, .retry, .signedOut: return .welcome
        case .signedIn, nil: break
        }
        if scope != nil { return .home }
        if let removed { return .removed(removed) }
        if identity.value != nil, organizations.isEmpty { return .noOrganization }
        return identity.failed ? .failed : .opening
    }

    /// The server refuses this version: it shows what was saved and reads nothing.
    private var outdated: Bool {
        if case .upgradeRequired = native?.phase { return true }
        return false
    }
    /// The organization whose access ended while it was open, named on the Access board's "No access to" screen
    /// until you switch to another organization.
    private(set) var removed: String?
    @ObservationIgnored private var checkingAccess = false
    /// A refusal that came while another check read the account, with the organization's name from before that read.
    @ObservationIgnored private var checkAfter: (key: OrganizationKey, name: String?)?
    /// Who the account is, kept for a launch without a connection, in the order it was read.
    @ObservationIgnored private let identitySaves = SerialSaves()
    @ObservationIgnored private var sessionDraftWrites = NewSessionWrites()

    init(transport: any ShellTransport, credentials: @escaping () -> ChatCacheKey.Account, cache: any AppCache,
         now: @escaping () -> Date, uuid: @escaping () -> UUID) {
        self.credentials = .fixture(transport, credentials)
        self.cache = cache
        self.now = now
        self.uuid = uuid
    }

    init(native: NativeAccount, cache: any AppCache, now: @escaping () -> Date = Date.init) {
        credentials = .native(native)
        self.cache = cache
        self.now = now
        uuid = UUID.init
    }

    /// Reads the account's organizations again, as on the no-organization and access removed screens.
    func checkAgain() async {
        // The screen on show stays while the account is read, and stays if that read fails or still names no
        // organization: only one to open replaces it.
        guard scope == nil, identity.value != nil else { return }
        let request = identity
        await open(fresh: true)
        guard identity === request, !request.failed, scope == nil, let id = organizations.first?.id else { return }
        select(id)
    }

    /// A read of the organization on screen was refused as if it didn't exist. The account is read again: when the
    /// server no longer names the organization, its saved data goes and the Access removed screen replaces the app.
    /// Losing one organization doesn't sign you out.
    func accessMayHaveEnded(_ key: OrganizationKey) async {
        await checkAccess(key, name: nil)
    }

    /// What this account may open or do changed, or changes were missed. Its organizations are read first, because
    /// those it no longer names leave with everything saved of them; then the list on screen.
    func readAgain() async {
        if let key = scope?.key { await accessMayHaveEnded(key) } else { await open(fresh: true) }
        await scope?.workspaces.load()
    }

    private func checkAccess(_ key: OrganizationKey, name known: String?) async {
        guard let scope, scope.key == key, account == key.account else { return }
        let name = known ?? organizations.first { $0.id == key.organizationID }?.name
        // One account read at a time. A refusal that comes meanwhile, for the organization you switched to or this
        // one again, is checked with a read sent after it once this one ends.
        guard !checkingAccess else {
            checkAfter = (key, name)
            return
        }
        checkingAccess = true
        await open(fresh: true)
        checkingAccess = false
        await leaveIfGone(scope, name: name)
        guard let next = checkAfter else { return }
        checkAfter = nil
        await checkAccess(next.key, name: next.name)
    }

    /// After a fresh read of the account: the organization on screen leaves when the server no longer names it.
    private func leaveIfGone(_ scope: OrganizationStores, name: String?) async {
        let key = scope.key
        guard self.scope === scope, account == key.account, identity.value != nil, !identity.failed,
              !organizations.contains(where: { $0.id == key.organizationID }) else { return }
        // The fresh read already erased it; this one follows the stores' end, so nothing they still save stays.
        scope.invalidate()
        self.scope = nil
        removed = name ?? ""
        try? await cache.purgeOrganizations(of: key.account, keeping: Set(organizations.map(\.id)))
    }

    /// `fresh` reads the server even when sign-in already gave the app this account's organizations. `checked` is who
    /// the check of the saved sign-in found the account is, a moment ago. It replaces only the saved copy, with no
    /// read after it: every account read sent while that copy shows waits for a check, so one answered, or on its way,
    /// is newer.
    func open(fresh: Bool = false, checked: CloudMeResponse? = nil) async {
        let current: ChatCacheKey.Account
        let transport: any ShellTransport
        var bound: CloudMeResponse?
        switch credentials {
        case .fixture(let fixture, let get):
            current = get()
            transport = fixture
        case .native(let native):
            // What is on show stays as it is.
            if outdated, scope != nil || native.identity == nil { return }
            guard native.phase == .signedIn || outdated, let me = native.identity, let live = native.live,
                  let config = native.config else {
                resetScope()
                return
            }
            current = .init(environment: config.environment, accountID: me.user.id)
            transport = live
            bound = me
        }
        if account != current {
            resetScope()
            account = current
            views = ViewPreferences(journal: cache, account: current)
        }
        let request = identity
        // Sign-in's copy only seeds an empty read: a later open must not put it back over a newer server answer.
        if let bound, !fresh, request.value == nil { request.retain(bound) }
        let read: @MainActor @Sendable () async throws -> CloudMeResponse = { [transport, cache] in
            do {
                let result = try await transport.identity(for: current)
                guard result.user.id == current.accountID else { throw ShellError.mismatchedOwner }
                return result
            } catch {
                // Nothing to show and no server: the account opens on who it was when last read.
                if request.value == nil, showsSavedCopy(error), let saved = await SavedIdentity.read(cache, current),
                   request.value == nil {
                    request.retain(saved)
                }
                throw error
            }
        }
        let reading = fresh || request.value == nil
        // A connection lost before another read never leaves an organization on show that the check no longer named.
        if let checked, checked.user.id == current.accountID { await request.settle(checked) }
        else if fresh { await request.reload(read) } else if request.value == nil { await request.load(read) }
        guard identity === request, account == current, request.value != nil else { return }
        // Only a server's answer is kept for a launch without a connection, and only it says what goes: a copy that
        // was only saved can be older than what was saved after it.
        let answered = !request.failed && native?.unverified != true && !outdated
        if answered, let me = request.value {
            let writable = Set(organizations.filter { $0.workspaceCapabilities.cloud && !$0.viewOnly }.map(\.id))
            choices = choices.filter { writable.contains($0.key.organizationID) }
            if let scope, scope.organization()?.viewOnly != false || scope.isCloudOff { scope.chats.allowances.forgetAll() }
            if let scope, writable.contains(scope.key.organizationID) { scope.chats.writeAccessReturned() }
            if let inbox = cache.shared {
                try? await inbox.restrictSharing(to: writable, of: current)
                guard identity === request, account == current else { return }
            }
            let cache = cache, at = now()
            identitySaves.enqueue { await SavedIdentity.save(me, cache, current, at: at) }
        }
        // The server's complete membership list: chats, queued messages and creates of an organization it no longer
        // names go before any of this account's queues can resume, and stay refused until a later list names it.
        if answered, reading || scope == nil {
            sessionDraftWrites.keep(Set(organizations.map(\.id)))
            try? await cache.purgeOrganizations(of: current, keeping: Set(organizations.map(\.id)))
        }
        // After an organization's access ended, the next one waits for you to pick it.
        guard identity === request, account == current, scope == nil, removed == nil,
              let id = organizations.first?.id else { return }
        let preferred = entries.initialOrganization(for: current)
        select(organizations.first { $0.id == preferred }?.id ?? id)
    }

    /// The saved sign-in was checked after the app opened on the saved copy: Home goes by who the check found the
    /// account is (`checked`, or a fresh read without it), then what showed only that copy is read again.
    func verified(_ checked: CloudMeResponse? = nil) async {
        let shown = scope
        let name = shown.flatMap { shown in organizations.first { $0.id == shown.key.organizationID }?.name }
        await open(fresh: true, checked: checked)
        // The saved copy can be of an organization you have left since: it goes as a refused read would take it.
        if let shown { await leaveIfGone(shown, name: name) }
        entries.verified()
        await scope?.workspaces.refreshSaved()
        await scope?.icons.reconnected()
    }

    /// Finishes once who the account is has been saved for the next launch.
    func identitySaved() async { await identitySaves.settled() }

    private func resetScope() {
        if let account {
            entries.discard()
            SessionCardHints.clear(account)
        }
        choices.removeAll()
        sessionDraftWrites = NewSessionWrites()
        scope?.invalidate()
        scope = nil
        removed = nil
        identity.invalidate()
        identity = Resource()
        account = nil
        views = nil
    }

    func select(_ id: String) {
        let transport: any ShellTransport
        var settings: UserDefaults?
        switch credentials {
        case .fixture(let value, _):
            transport = value
            #if DEBUG
            if let suite = FixtureTransport.openingCache { settings = UserDefaults(suiteName: suite) }
            #endif
        case .native(let native):
            guard native.phase == .signedIn || outdated, let live = native.live else { return }
            transport = live
            settings = .standard
        }
        guard let account, let organization = organizations.first(where: { $0.id == id }), scope?.key.organizationID != id else { return }
        if let scope { choices[scope.key] = scope.chats.allowances.choices }
        scope?.invalidate()
        removed = nil
        let key = OrganizationKey(account: account, organizationID: id)
        let next = OrganizationStores(key: key, generation: uuid(), transport: transport, cache: cache,
                                      isPersonal: organization.isPersonal, now: now, views: views, settings: settings,
                                      draftWrites: sessionDraftWrites)
        next.shareIdentityConfirmed = { [weak self, weak next] in
            guard let self, let next, self.scope === next, !self.identity.missed, !self.outdated else { return false }
            if let native = self.native { return native.phase == .signedIn && !native.unverified }
            return true
        }
        next.organization = { [identity] in identity.value?.organizations.first { $0.id == id } }
        // Home resumes queues before any session screen exists. An unverified saved identity
        // can show Home but cannot authorize a post. A workspace outside the current page is unknown.
        next.chats.mayDispatch = { [weak next, identity, native] workspace in
            guard let next, !identity.missed, native?.unverified != true, next.canStartWorkspace,
                  next.authorizes(.workspace(workspace)) else { return false }
            if let native, native.phase != .signedIn { return false }
            return next.workspaces.document(workspace) == nil || next.mayWrite(in: workspace)
        }
        if let saved = choices.removeValue(forKey: key) { next.chats.allowances.choices = saved }
        next.recheckMembership = { [weak self] in await self?.accessMayHaveEnded(key) }
        // A queued refusal check can return before it reads membership. An external entry needs
        // an answer requested after delivery, for this exact instance of the organization.
        next.confirmEntryMembership = { [weak self, weak next] in
            guard let self, let next, self.scope === next else { return false }
            let name = next.organization()?.name
            await self.open(fresh: true)
            await self.leaveIfGone(next, name: name)
            return self.scope === next && !self.identity.missed && self.native?.unverified != true
        }
        next.workspaces.accessRefused = { [weak self] in
            Task { await self?.accessMayHaveEnded(key) }
        }
        scope = next
    }
}

/// The app keeps queued messages and what you haven't sent beside the transcripts, so sign-out removes all of them.
typealias AppCache = ChatCache & SendJournal & CreateJournal & PreferenceJournal & SavedReadJournal & AttachmentJournal

enum ShellError: Error { case mismatchedOwner, missingFixture, invalidHistory, historyChanged }

@MainActor
final class OrganizationStores {
    let key: OrganizationKey
    let generation: UUID
    let workspaces: WorkspaceStore
    let chats: ChatRegistry
    #if DEBUG
    var newChatStream: NewChatFixtureStream?
    #endif
    let icons: RepositoryIcons
    /// What you shared into this organization's chats; nil in a build without the share extension.
    let shared: SharedMessages?
    var shareIdentityConfirmed: () -> Bool = { false }
    /// The organization as the account was last read: its name in links, and what it and you may do.
    var organization: @MainActor () -> CloudOrganizationSummary? = { nil }
    /// What the cards above a chat's message field ask of the server beside sending a message.
    let recovery: any SessionTroubleRequests
    /// The new workspace being written on Home, for this organization only.
    let newWorkspace: WorkspaceDraft
    var startsActive = true
    /// Tests can move the scheduled check without changing foreground or manual checks.
    var startCheckDelay: Duration?
    func resumeStarts() {
        for item in newWorkspace.starts { item.check(in: self, automatic: true) }
    }
    var recheckMembership: @MainActor () async -> Void = {}
    var confirmEntryMembership: @MainActor () async -> Bool = { true }
    /// The account's own store: what lies in it goes at sign-out, and with an organization or workspace you lose.
    let cache: any AppCache
    /// Purges and reactivations of saved workspace data, one at a time in the order access changed.
    private var accessChanges: Task<Void, Never>?
    private var valid = true

    init(key: OrganizationKey, generation: UUID, transport: any ShellTransport, cache: any AppCache,
         isPersonal: Bool, now: @escaping () -> Date, views: ViewPreferences? = nil, settings: UserDefaults? = nil,
         draftWrites: NewSessionWrites = NewSessionWrites()) {
        self.key = key
        self.generation = generation
        self.cache = cache
        recovery = transport
        #if DEBUG
        // Keep the uncertain card available through the accessibility audit.
        if transport is FixtureTransport, FixtureTransport.createUnreachable { startCheckDelay = .seconds(3_600) }
        #endif
        newWorkspace = WorkspaceDraft(journal: cache, owner: key, writes: draftWrites)
        newWorkspace.loadDraft()
        let copy = SavedCopy(journal: cache, owner: key)
        icons = RepositoryIcons(owner: key, transport: transport, copy: copy, now: now)
        let drafts = UnsentDrafts(copy: copy, now: now)
        let workspaces = WorkspaceStore(owner: key, transport: transport, isPersonal: isPersonal, now: now, views: views,
                                        saved: cache, drafts: drafts)
        self.workspaces = workspaces
        chats = ChatRegistry(owner: key, cache: cache, transport: transport, metadata: workspaces.session,
                             findSummary: { [weak workspaces] chat in await workspaces?.loadSessions(in: chat.workspace, fresh: true) },
                             drafts: drafts, settings: settings)
        let chats = chats
        shared = cache.shared.map {
            SharedMessages(owner: key, inbox: $0, files: cache.attachments, workspaces: workspaces, chats: chats)
        }
        let bridges = chats.bridges
        workspaces.mayReadGit = { [weak self] key in self?.mayWrite(in: key) == true }
        workspaces.ask = { try await bridges[$0].request($1, $2, timeout: .seconds(20)) }
        chats.savedQueue = { [weak workspaces] in workspaces?.savedQueue($0) }
        chats.machineStopped = { [weak workspaces] in workspaces?.stoppedSince($0) ?? false }
        chats.mayAllow = { [weak self] chat in
            guard let self, organization() != nil, authorizes(.chat(chat)) else { return false }
            return mayWrite(in: chat.workspace) && workspaces.hasConfirmedSession(chat) && !workspaces.isClosed(chat)
        }
        workspaces.abandonedStart = { [weak newWorkspace] in newWorkspace?.abandoned.contains($0) == true }
        workspaces.startChanged = { [weak self] id in
            guard let self else { return }
            for item in newWorkspace.starts where item.receipt.workspace?.workspaceID.lowercased() == id {
                item.check(in: self, automatic: true)
            }
        }
        workspaces.writingEnded = { [weak chats] in chats?.allowances.forget($0) }
        workspaces.chatEnded = { [weak chats] in chats?.allowances.forget($0) }
        chats.nameFirst = { [weak workspaces] in await workspaces?.nameFirstMessage($0, title: $1) }
        chats.chatMissing = { [weak workspaces] in workspaces?.chatMissing($0) }
        workspaces.chatsDeleted = { [weak self] workspace, ids, list in
            guard let self else { return }
            let recovery = self.chats.deleted(ids, in: workspace, list: list)
            self.changeAccess {
                try? await $0.eraseTranscripts(ids, in: workspace)
                await recovery.value
            }
        }
        // A list read sent after a removal that names the workspace again confirms access: its saved data reopens,
        // empty, before the row shows.
        workspaces.accessConfirmed = { [weak self] workspace in await self?.changeAccess { try await $0.activate(workspace) }.value }
    }

    /// Finishes once every purge or reactivation asked for so far is saved.
    func accessSettled() async { await accessChanges?.value }

    @discardableResult
    private func changeAccess(_ change: @escaping @Sendable (any AppCache) async throws -> Void) -> Task<Void, Never> {
        let previous = accessChanges, cache = cache
        let next = Task {
            await previous?.value
            try? await change(cache)
        }
        accessChanges = next
        return next
    }

    func authorizes(_ route: Route) -> Bool {
        guard valid else { return false }
        switch route {
        case .createWorkspace(let owner), .creating(let owner): return owner == key
        case .starting(let owner, let id):
            return owner == key && (newWorkspace.starts.contains { $0.id == id } || newWorkspace.finished[id] != nil)
        case .workspace(let workspace):
            return key.workspace(workspace.workspaceID) == workspace && !workspaces.isRevoked(workspace.workspaceID)
        case .chat(let chat): return workspaces.session(chat) != nil || workspaces.isStarted(chat)
        }
    }

    func invalidate() {
        valid = false
        workspaces.invalidate()
        chats.invalidate()
        icons.invalidate()
        shared?.invalidate()
        newWorkspace.invalidate()
    }

    /// Account-stream notices for this organization. Each names only what changed; reads stay with the stores.
    func apply(_ effect: AccountStreamEffect, visibleChat: ChatStore?) {
        guard valid else { return }
        switch effect {
        case let .messages(target, chatID, revision):
            guard target.organizationId == key.organizationID.lowercased(),
                  let workspaceID = workspaces.workspaceID(matching: target.workspaceId),
                  let chat = chats.existing(ChatCacheKey(workspace: key.workspace(workspaceID), chatID: chatID)) else { return }
            Task { await chat.noticed(revision: revision) }
        case .live(let snapshot):
            workspaces.setLive(snapshot)
            workspaces.updateCoverage(chats.provesLive)
            chats.setLive(snapshot, workspaceID: { self.workspaces.workspaceID(matching: $0) })
        case .removed(let workspaceID):
            // The server's word that access ended (a refusal or a lost socket is not): forget it in memory, then erase
            // its transcripts and queued messages, so no late answer and no relaunch can bring them back.
            let workspace = key.workspace(workspaces.workspaceID(matching: workspaceID) ?? workspaceID)
            workspaces.revoke(workspace.workspaceID)
            chats.invalidate(workspace: workspace)
            shared?.forget(workspace)
            changeAccess { try await $0.purge(workspace) }
        case .resynced:
            // A turn may have ended while the stream was away; without a read its message would hold the queue.
            if let visibleChat {
                Task {
                    await visibleChat.open()
                    await visibleChat.sender.receiptsChanged()
                }
            }
        case let .receipt(target, chatID, _):
            guard target.organizationId == key.organizationID.lowercased(),
                  let workspaceID = workspaces.workspaceID(matching: target.workspaceId),
                  let chat = chats.existing(ChatCacheKey(workspace: key.workspace(workspaceID), chatID: chatID)) else { return }
            Task { await chat.sender.receiptsChanged() }
        case .coverageChanged:
            workspaces.updateCoverage(chats.provesLive)
        case .send, .renew, .followAt:
            break
        }
    }
}
