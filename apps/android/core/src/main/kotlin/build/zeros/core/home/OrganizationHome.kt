package build.zeros.core.home

import build.zeros.core.ArchivedFilter
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.StreamTransport
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceList
import build.zeros.core.WorkspaceLists
import build.zeros.core.WorkspaceListsState
import build.zeros.core.above.ChatDesk
import build.zeros.core.above.ChatDesks
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Chats
import build.zeros.core.chat.KeptChats
import build.zeros.core.chat.Writer
import build.zeros.core.chat.Writers
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.create.CreateCatalog
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.WorkspaceCreates
import build.zeros.core.instantOf
import build.zeros.core.link.WorkspaceLinks
import build.zeros.core.link.takeOut
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.AccountEdits
import build.zeros.core.rooms.Rooms
import build.zeros.core.rooms.WaitingMessages
import build.zeros.core.rooms.WrittenMessages
import build.zeros.core.rooms.written
import build.zeros.core.send.AttachedChats
import build.zeros.core.send.ChatSenders
import build.zeros.core.send.MessageContent
import build.zeros.core.send.SavedSends
import build.zeros.core.send.unsent
import build.zeros.core.sharedCheckoutPath
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import java.time.Clock
import java.time.Instant

/** One organization's Home, as long as the person is in it. Everything it keeps runs on the one thread of [scope]. */
public class OrganizationHome internal constructor(
    private val account: AccountKey,
    public val organizationId: String,
    /** Its name in addresses. */
    public val slug: String?,
    private val client: CloudClient,
    streams: StreamTransport,
    accountPictures: AccountPictures,
    private val preferences: HomePreferences,
    private val saved: SavedReads,
    keptChats: KeptChats,
    savedSends: SavedSends,
    /** Whether messages leave this phone. */
    public val sends: Boolean,
    private val isOnline: StateFlow<Boolean>,
    private val saves: OrderedSaves,
    edits: AccountEdits,
    private val scope: CoroutineScope,
    private val clock: Clock,
    /** Someone turned cloud workspaces off for the organization. */
    isCloudOff: Flow<Boolean>,
    /** Tracks even interruptions too short to put a reconnecting notice on screen. */
    public val isLive: Flow<Boolean> = isOnline,
) {
    /** What the agents are at, by workspace and session. */
    private class Agents(
        /** As last heard: while nothing is heard, an agent at work stays at work. */
        val chats: Map<String, Map<String, LiveState>> = emptyMap(),
        /** The workspaces that are heard of now. */
        val current: Set<String> = emptySet(),
        /** The others that were, with the workspace as it was read before that. */
        val left: Map<String, Workspace?> = emptyMap(),
    ) {
        /**
         * What it is at now. A machine that was read as stopped after it was last heard of has ended the work of its
         * agent.
         */
        fun at(workspace: Workspace): Map<String, LiveState> {
            val id = workspace.id.lowercase()
            val chats = chats[id].orEmpty()
            val hasEnded = id !in current && workspace.isAtRest && left[id] !== workspace
            return if (hasEnded) chats.filterValues { it != LiveState.Working } else chats
        }

        operator fun minus(id: String) = Agents(chats - id, current - id, left - id)
    }

    private val lists = WorkspaceLists(account, organizationId, client, saved, scope, clock)
    private val agents = MutableStateFlow(Agents())
    private val unread = MutableStateFlow(UnreadWorkspaces())
    private var isUnreadRestored = false
    private val open = MutableStateFlow<String?>(null)

    /** The account whose home it is. */
    public val viewerId: String get() = account.accountId

    public val createCatalog: CreateCatalog by lazy { CreateCatalog(client, organizationId) }

    public fun createSources(): List<Workspace> = lists.state.value.known

    private var creating: WorkspaceCreates? = null

    /** Delivery borrows the same owner as the visible screen. */
    @Synchronized
    public fun creates(
        saved: SavedCreates,
        fields: Drafts,
    ): WorkspaceCreates =
        creating ?: WorkspaceCreates(
            account,
            organizationId,
            client,
            saved,
            isOnline,
            scope,
            senders,
            fields,
            links,
            clock,
            onCreated = { made ->
                val chats = rooms.open(made.workspace.id)
                // The sender can read an empty chat list before the first prompt arrives.
                val written = fields.unsent.value.keys + senders.unsent.value + made.chat
                val here = chats.address
                val waiting =
                    written.filter {
                        it.workspace.placement == here.placement &&
                            it.workspace.organizationId.equals(here.organizationId, ignoreCase = true) &&
                            it.workspace.workspaceId.equals(here.workspaceId, ignoreCase = true)
                    }
                chats.keep(waiting.mapTo(mutableSetOf()) { it.chatId })
            },
        ).also { creating = it }

    public val icons: RepositoryIcons =
        RepositoryIcons(account, organizationId, client, accountPictures, saved, saves, scope, clock)

    public val chats: Chats = Chats(organizationId, client, keptChats, scope, clock)

    private val writers = Writers(organizationId, account.accountId, client, scope)

    public val links: WorkspaceLinks = WorkspaceLinks(client, streams, scope, clock)

    public val workspaces: OpenWorkspaces =
        OpenWorkspaces(
            account,
            organizationId,
            client,
            saved,
            links::open,
            ::workspace,
            { rooms.open(it) },
            ::agents,
            { lists.changed(it.id) },
            scope,
            clock,
            delivered = { workspace, chat, message -> senders.open(workspace, chat).delivered(message) },
        )

    public val rooms: Rooms =
        Rooms(
            account,
            organizationId,
            client,
            saved,
            ::workspace,
            ::agents,
            SenderMessages(),
            edits,
            scope,
            clock,
        )

    /**
     * Lets the machine of a workspace run, which a message to its agent does by itself. The lists show how it goes.
     * Throws [CloudFailure].
     */
    public suspend fun start(workspaceId: String) {
        withContext(scope.coroutineContext.minusKey(Job)) {
            val workspace = lists.state.value.find(workspaceId) ?: return@withContext
            if (workspace.archivedAt != null) return@withContext
            client.start(workspace)
            lists.changed(workspaceId)
        }
    }

    /** For the message field. */
    public fun composerLink(workspaceId: String): ComposerLink {
        val link = links.open(workspaceId)
        return ComposerLink(workspaceId, link, client, isOnline, link::stayOpen)
    }

    private val mutableSettled =
        MutableSharedFlow<MessageContent>(extraBufferCapacity = 64, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /** Messages that nobody needs their files for any more: they arrived for good, or were deleted. */
    public val settled: Flow<MessageContent> = mutableSettled.asSharedFlow()

    private val mutableEnded = MutableStateFlow(emptySet<String>())

    /** The workspaces that this account lost since the app was opened. */
    public val ended: StateFlow<Set<String>> = mutableEnded.asStateFlow()

    private val uploader = CompletableDeferred<suspend (ChatAddress, Draft) -> Draft?>()

    public val senders: ChatSenders =
        ChatSenders(
            account = account,
            organizationId = organizationId,
            client = client,
            saved = savedSends,
            files =
                AttachedChats(
                    upload = { chat, draft -> uploader.await().invoke(chat, draft) },
                    open = { workspaceId, chatId -> chats.open(workspaceId, chatId) },
                    checkoutPath = {
                        lists.state.value
                            .find(it)
                            ?.sharedCheckoutPath
                    },
                    clock = clock,
                ),
            takeOut = { chat, messageId, history, check ->
                val workspaceId = chat.workspace.workspaceId
                val removed = links.open(workspaceId).takeOut(chat.chatId, messageId, history, check)
                if (removed) chats.open(workspaceId, chat.chatId).removed(messageId)
                removed
            },
            sends = sends,
            chats = chats,
            isOnline = isOnline,
            live = ::live,
            workspace = ::workspace,
            scope = scope,
            clock = clock,
            onArrived = { chat, message ->
                rooms
                    .open(
                        chat.workspace.workspaceId,
                    ).accepted(chat.chatId, message.id, message.content.text, message.options)
            },
            onGone = { mutableSettled.tryEmit(it.content) },
            open = { rooms.open(it.workspace.workspaceId).openFor(it.chatId) },
            stillOpen = { rooms.open(it.workspace.workspaceId).stillOpen(it.chatId) },
        )

    @Volatile private var drafts: Drafts? = null

    /** The message fields are created lazily on the main thread. */
    public fun attachDrafts(
        fields: Drafts,
        upload: (suspend (ChatAddress, Draft) -> Draft?)? = null,
    ) {
        if (upload != null) uploader.complete(upload)
        drafts = fields
    }

    private inner class SenderMessages : WaitingMessages {
        private val ChatAddress.sender get() = senders.open(workspace.workspaceId, chatId)

        override fun withdrawSend(chat: ChatAddress): Boolean = drafts?.withdrawSend(chat) == true

        override fun deleted(chat: ChatAddress) = senders.deleted(chat)

        override suspend fun count(chat: ChatAddress) =
            chat.sender.state
                .first { it.isReady }
                .unsent

        override suspend fun hold(
            chat: ChatAddress,
            isHeld: Boolean,
        ) = chat.sender.hold(isHeld, delete = isHeld, drafts = drafts)

        override suspend fun clear(chat: ChatAddress) = chat.sender.clear()

        override suspend fun pause(chat: ChatAddress) = chat.sender.pause()

        override suspend fun resume(chat: ChatAddress) = chat.sender.resume()
    }

    private val desks =
        ChatDesks(
            writers = writers,
            account = account,
            organizationId = organizationId,
            client = client,
            chats = chats,
            links = links,
            senders = senders,
            saved = saved,
            saves = saves,
            live = ::live,
            workspace = ::workspace,
            askWorkspace = lists::changed,
            isListed =
                lists.state
                    .map { it.active.workspaces != null && !it.active.isSaved }
                    .stateIn(scope, SharingStarted.Eagerly, false),
            isOnline = isOnline,
            isCloudOff = isCloudOff.stateIn(scope, SharingStarted.Eagerly, false),
            scope = scope,
            clock = clock,
        )

    public val state: StateFlow<HomeState> =
        combine(lists.state, preferences.view, agents, unread, ::home)
            .stateIn(scope, SharingStarted.Eagerly, HomeState(organizationId))

    /** What the agents of one workspace are at, by session. The ones that aren't here are idle, or not heard of. */
    public fun agents(workspaceId: String): Flow<Map<String, LiveState>> =
        combine(lists.state, agents) { lists, agents ->
            lists.find(workspaceId)?.let(agents::at).orEmpty()
        }.distinctUntilChanged()

    /** Only what this live subscription confirms, without the last known state of a disconnected workspace. */
    public fun currentAgents(workspaceId: String): Flow<Map<String, LiveState>> {
        val id = workspaceId.lowercase()
        return agents.map { if (id in it.current) it.chats[id].orEmpty() else emptyMap() }.distinctUntilChanged()
    }

    /** One workspace as it was read last, also once it is archived. Null while no list has it. */
    public fun currentWorkspace(id: String): Workspace? = lists.state.value.find(id)

    public fun workspace(id: String): Flow<Workspace?> = lists.state.map { it.find(id) }.distinctUntilChanged()

    /** For its name, also while only an earlier start of the app knows it. Nothing else may go by that. */
    public fun shownWorkspace(id: String): Flow<Workspace?> =
        lists.state.map { it.find(id) ?: it.earlier(id) }.distinctUntilChanged()

    /** The known writers in [chat], by the id of the message. Nobody else does where nothing is shared. */
    @OptIn(ExperimentalCoroutinesApi::class)
    public fun writers(chat: Chat): Flow<Map<String, Writer>> =
        workspace(chat.address.workspace.workspaceId)
            .map { it?.following != null }
            .distinctUntilChanged()
            .flatMapLatest { isShared -> if (isShared) writers.of(chat) else flowOf(emptyMap()) }

    public fun stopperNames(ids: Set<String>): Flow<Map<String, Writer>> = flow { emit(writers.names(ids)) }

    /** A shared chat lists only messages this phone or the server can identify as ours. */
    @OptIn(ExperimentalCoroutinesApi::class)
    public fun yourMessages(chat: Chat): Flow<WrittenMessages> =
        workspace(chat.address.workspace.workspaceId)
            .map { workspace -> workspace?.let { it.following != null } }
            .distinctUntilChanged()
            .flatMapLatest { shared ->
                when (shared) {
                    null -> {
                        flowOf(WrittenMessages())
                    }

                    false -> {
                        chat.written()
                    }

                    true -> {
                        val sender = senders.open(chat.address.workspace.workspaceId, chat.address.chatId)
                        combine(chat.written(), writers.mine(chat, sender.sentIds)) { written, mine ->
                            written.copy(
                                messages = written.messages?.filter { it.id in mine },
                                isComplete = written.isComplete && mine.isComplete,
                                failure = mine.failure ?: written.failure,
                            )
                        }
                    }
                }
            }

    public fun retrySenders(chat: Chat): Unit = writers.retrySenders(chat)

    public fun refreshMembers(): Unit = writers.refresh()

    /** The name of another member, when they still belong to this organization. */
    public fun memberName(id: String): Flow<String?> = writers.name(id)

    /** The workspaces whose agents the live connection should tell about, the open one first. */
    internal val followed: Flow<List<String>> =
        combine(lists.state, open) { lists, open ->
            val active =
                lists.active.workspaces
                    .orEmpty()
                    .sortedByDescending { it.updated ?: Instant.MIN }
                    .map { it.id.lowercase() }
            (listOfNotNull(open) + active).distinct()
        }.distinctUntilChanged()

    /** The server answered as if the organization didn't exist, which it does once the account's access has ended. */
    internal val isRefused: Flow<Boolean> =
        lists.state.map { it.active.failure?.status == NOT_FOUND }.distinctUntilChanged()

    init {
        scope.launch { restoreUnread() }
        scope.launch {
            preferences.restored()
            launch { lists.load(ArchivedFilter.Exclude) }
            combine(lists.state, preferences.view, ::needsArchived).filter { it }.first()
            // From now on every refresh reads it as well.
            lists.load(ArchivedFilter.Only)
        }
        scope.launch {
            lists.state
                .mapNotNull { lists -> lists.active.takeUnless { it.isSaved }?.workspaces }
                .map { active -> active.mapTo(mutableSetOf()) { it.id.lowercase() } }
                .distinctUntilChanged()
                .collect {
                    chats.keepOnly(it)
                    rooms.keepOnly(it)
                }
        }
        scope.launch {
            lists.state
                .map { lists ->
                    lists.active.workspaces
                        .orEmpty()
                        .filter { it.isRunning }
                }.map { running -> running.mapTo(mutableSetOf()) { it.id.lowercase() } }
                .distinctUntilChanged()
                .collect(links::heard)
        }
        scope.launch {
            // The open one can be archived while the phone hears nothing. The next list only leaves it out.
            combine(
                lists.state,
                open,
            ) { lists, id -> id.takeIf { lists.active.isRead && lists.find(id ?: "") == null } }
                .distinctUntilChanged()
                .collect { missing -> missing?.let(lists::changed) }
        }
    }

    /** Where the person deals with one session. Always the same one for that. */
    public fun desk(
        workspaceId: String,
        chatId: String,
    ): ChatDesk = desks.open(workspaceId, chatId)

    /** What the agent of one session does. Null while that isn't known. */
    private fun live(chat: ChatAddress): Flow<LiveState?> {
        val id = chat.workspace.workspaceId
        return agents
            .map { if (id in it.current) it.chats[id]?.get(chat.chatId) ?: LiveState.Idle else null }
            .distinctUntilChanged()
    }

    /** Reads everything again. False when the server didn't answer. */
    public suspend fun refresh(): Boolean =
        scope
            .async {
                launch { icons.refresh(asked = true) }
                lists.refresh()
                !home(lists.state.value, preferences.view.value, agents.value, unread.value).isMissed
            }.await()

    /** There is reason to think that what couldn't be read can be read now. */
    internal fun catchUp() {
        scope.launch {
            launch { icons.catchUp() }
            chats.askAgain()
            links.retry()
            if (state.value.isMissed) lists.refresh()
        }
    }

    public fun change(change: (HomeView) -> HomeView) {
        scope.launch { preferences.change(change) }
    }

    /** The workspace is on screen until [leave]. */
    public fun show(workspaceId: String) {
        scope.launch {
            writers.refresh()
            open.value = workspaceId.lowercase()
            read(workspaceId)
        }
    }

    /** Another one can be on screen by then. */
    public fun leave(workspaceId: String) {
        scope.launch { open.compareAndSet(workspaceId.lowercase(), null) }
    }

    /** Opened means seen: what its agent finished is no longer news. */
    public fun read(workspaceId: String) {
        scope.launch {
            val id = workspaceId.lowercase()
            note(unread.value.read(id))
            if (preferences.view.value.opened
                    .firstOrNull() != id
            ) {
                preferences.change { it.open(id) }
            }
        }
    }

    internal fun notice(notice: LiveNotice) {
        rooms.heard(notice)
        when (notice) {
            LiveNotice.Everything -> {
                scope.launch { lists.refresh() }
                chats.askAgain()
            }

            is LiveNotice.ChatsChanged -> {
                chats.heard(notice)
            }

            is LiveNotice.WorkspaceChanged -> {
                if (notice.organizationId.equals(organizationId, ignoreCase = true)) lists.changed(notice.workspaceId)
            }

            is LiveNotice.WorkspaceRemoved -> {
                val id = notice.workspaceId.lowercase()
                mutableEnded.update { it + id }
                lists.remove(id)
                agents.value -= id
                chats.remove(id)
                links.remove(id)
                rooms.remove(id)
                senders.remove(id)
                desks.remove(id)
                workspaces.remove(id)
                note(unread.value.forget(id))
            }
        }
    }

    /** What the live connection says now. A workspace that is missing isn't heard of, which is never the same as idle. */
    internal fun heard(turns: Map<String, Map<String, LiveState>>) {
        val before = agents.value
        val known =
            lists.state.value.known
                .associateBy { it.id.lowercase() }
        val heard = turns.filterKeys { it in known }
        rooms.heard(heard)
        val left = (before.current - heard.keys).associateWith { known[it] }
        agents.value = Agents(before.chats + heard, heard.keys, before.left - heard.keys + left)
        val news = heard.filter { (id, chats) -> before.chats[id] != chats }
        note(news.entries.fold(unread.value) { all, (id, chats) -> all.heard(id, chats, isOpen = id == open.value) })
    }

    private fun note(next: UnreadWorkspaces) {
        if (next == unread.value) return
        unread.value = next
        if (isUnreadRestored) saveUnread()
    }

    private suspend fun restoreUnread() {
        val copy = saved.read(account, owner, UNREAD)?.let { decoded(it.value) }
        val restored =
            unread.value
                .after(copy ?: UnreadWorkspaces(), agents.value.chats, open.value)
                .let { ended.value.fold(it, UnreadWorkspaces::forget) }
        unread.value = restored
        isUnreadRestored = true
        if (restored != (copy ?: UnreadWorkspaces())) saveUnread()
    }

    private fun saveUnread(): Unit = saves.save(owner, UNREAD, WireJson.encodeToString(unread.value))

    private fun decoded(value: String): UnreadWorkspaces? =
        try {
            WireJson.decodeFromString<UnreadWorkspaces>(value)
        } catch (_: SerializationException) {
            null
        }

    private val owner get() = SavedReadOwner.Organization(organizationId)

    private fun home(
        lists: WorkspaceListsState,
        choices: HomeView,
        agents: Agents,
        unread: UnreadWorkspaces,
    ): HomeState {
        val home = known(lists, choices, agents, unread)
        val copies = WorkspaceListsState(lists.active.orEarlier(), lists.archived.orEarlier())
        if (copies.active === lists.active && copies.archived === lists.archived) return home
        // An old copy without a workspace doesn't say that there is none.
        return home.copy(
            earlier = known(copies, choices, agents, unread).takeIf { it.content == HomeContent.Rows },
        )
    }

    private fun WorkspaceList.orEarlier(): WorkspaceList =
        if (workspaces == null && earlier != null) copy(workspaces = earlier, isSaved = true) else this

    private fun known(
        lists: WorkspaceListsState,
        choices: HomeView,
        agents: Agents,
        unread: UnreadWorkspaces,
    ): HomeState {
        val needed = listOfNotNull(lists.active, lists.archived.takeIf { needsArchived(lists, choices) })
        val rows =
            listOfNotNull(lists.active, lists.archived.takeIf { choices.includesArchived })
                .flatMap { it.workspaces.orEmpty() }
                .map { row(it, agents, unread) }
                .sortedWith(compareByDescending<HomeRow> { it.updatedAt ?: Instant.MIN }.thenBy { it.id })
        val sharesTeam = rows.any { it.workspace.following != null }
        val missing = needed.filter { it.workspaces == null }
        return HomeState(
            organizationId = organizationId,
            content =
                when {
                    rows.any { it.owner != null } -> HomeContent.Rows
                    missing.any { it.failure != null } -> HomeContent.Unavailable
                    missing.isNotEmpty() -> HomeContent.Loading
                    lists.archived.hasOwned -> HomeContent.OnlyArchived
                    else -> HomeContent.Empty
                },
            rows = rows,
            view = if (sharesTeam) choices else choices.withoutOwners,
            sharesTeam = sharesTeam,
            isMissed = needed.any { it.failure != null },
        )
    }

    /** Without an active one, only the archived list can say whether there are workspaces. */
    private fun needsArchived(
        lists: WorkspaceListsState,
        choices: HomeView,
    ): Boolean = choices.includesArchived || (lists.active.workspaces != null && !lists.active.hasOwned)

    private val WorkspaceListsState.known get() = active.workspaces.orEmpty() + archived.workspaces.orEmpty()

    private val WorkspaceList.isRead: Boolean get() = workspaces != null && !isSaved

    private val WorkspaceList.hasOwned: Boolean get() = workspaces.orEmpty().any { it.owner != null }

    /** Whose work it is, as on the Mac. */
    private val Workspace.owner: WorkspaceOwner?
        get() =
            when {
                following == null || creatorUserId == account.accountId -> WorkspaceOwner.Mine
                following || pinned == true -> WorkspaceOwner.Following
                else -> null
            }

    private fun row(
        workspace: Workspace,
        agents: Agents,
        unread: UnreadWorkspaces,
    ): HomeRow {
        val isUnread = workspace.id.lowercase() in unread
        val chats = agents.at(workspace).values
        val status = AgentStatus.of(workspace.machineFailed || workspace.setupFailed, chats, isUnread)
        return HomeRow(
            workspace = workspace,
            status = status,
            state = RowState.of(workspace, chats, status),
            owner = workspace.owner,
            pullRequests = workspace.pullRequestMarks,
            isUnread = isUnread,
            // The first screen that can write a message brings the drafts.
            hasDraft = false,
            updatedAt = workspace.updated,
            createdAt = workspace.madeAt,
        )
    }

    private val Workspace.updated: Instant? get() = instantOf(activeAt) ?: madeAt

    private companion object {
        const val UNREAD = "unread"
        const val NOT_FOUND = 404
    }
}
