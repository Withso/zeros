package build.zeros.session.workspace

import android.content.Context
import android.content.SharedPreferences
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.unit.dp
import androidx.core.content.edit
import build.zeros.core.Workspace
import build.zeros.core.changes.Checkout
import build.zeros.core.changes.TurnChanges
import build.zeros.core.changes.TurnChangesReader
import build.zeros.core.changes.checkoutFor
import build.zeros.core.changes.turnPullRequest
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.Connection
import build.zeros.core.home.OpenWorkspace
import build.zeros.core.home.OrganizationHome
import build.zeros.core.home.hasOpenTurn
import build.zeros.core.live.LiveState
import build.zeros.core.pulls.AgentJob
import build.zeros.core.pulls.JobOutcome
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestFix
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.rooms.DetailsLinks
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionNotice
import build.zeros.core.rooms.SessionNotices
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.Setup
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.core.transcripts.ReadTranscript
import build.zeros.core.transcripts.TranscriptUse
import build.zeros.core.turns.Merge
import build.zeros.session.WhileStarted
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import build.zeros.core.pulls.PullRequestPage as ReviewPage

/** What the [WorkspaceDesk] leaves to the rest of the session. What is null isn't offered. */
public class WorkspaceDeskRequests(
    /** Gives a job to the agent of a session, as a message of the person. False if it can't take one now. */
    public val send: (suspend (chatId: String, job: AgentJob) -> Boolean)? = null,
    /** Shows one message of a session, which is on screen by then. */
    public val goTo: ((chatId: String, messageId: String) -> Unit)? = null,
    public val openContext: (() -> Unit)? = null,
    public val openTools: (() -> Unit)? = null,
    public val visitDraft: ((ChatAddress) -> Unit)? = null,
    public val attach: ((chat: ChatAddress, comment: TileContent.Comment) -> Boolean)? = null,
)

/**
 * Everything around the sessions of one workspace that opens over the one on screen: menus, pages, sheets and questions.
 * [Over] draws it, and the rest of this is for the places of the session's frame.
 */
@Stable
public class WorkspaceDesk internal constructor(
    internal val home: OrganizationHome,
    private val workspaceId: String,
    seen: SeenOnDesk,
    internal val opened: OpenedOnDesk,
    internal val visit: PullVisit,
    internal val notices: SessionNotices,
    private val scope: CoroutineScope,
    private val phone: DeskPhone,
    internal val textSize: FileTextSize,
) {
    private val preferences = phone.context.getSharedPreferences("chat-display", Context.MODE_PRIVATE)
    internal var showsInBetween: Boolean by mutableStateOf(preferences.getBoolean(IN_BETWEEN, true))
        private set

    internal fun toggleInBetween() {
        preferences.edit { putBoolean(IN_BETWEEN, !preferences.getBoolean(IN_BETWEEN, true)) }
    }

    /** Another open workspace can change this phone-wide setting. */
    internal fun observeDisplay(): () -> Unit {
        fun refresh() {
            showsInBetween = preferences.getBoolean(IN_BETWEEN, true)
        }
        val listener =
            SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
                if (key == null || key == IN_BETWEEN) refresh()
            }
        preferences.registerOnSharedPreferenceChangeListener(listener)
        refresh()
        return { preferences.unregisterOnSharedPreferenceChangeListener(listener) }
    }

    internal val rooms: WorkspaceRooms = home.rooms.open(workspaceId)

    internal val workspace: Workspace? by seen.workspace
    internal val around: OpenWorkspace? by seen.around
    internal val sessions: RoomsState by seen.sessions
    internal val connection: Connection by seen.connection
    internal val links: DetailsLinks? by seen.links
    internal val requests: WorkspaceDeskRequests by seen.requests
    internal val drafts: Flow<Map<String, UnsentDraft>> by seen.drafts
    internal val rights: SessionRights? by derivedStateOf { workspace?.let { SessionRights.of(it, home.viewerId) } }

    /** An agent has an open turn in one of the sessions, not only in the one on screen. */
    internal val isAgentWorking: Boolean by derivedStateOf { seen.agents.value.hasOpenTurn }

    /** The one that gets a new name. It can be deleted on another device in the meantime, and then there is nothing to ask. */
    internal val renaming: Room? get() = opened.renaming?.let(sessions::room)

    /** The session on screen, once the server knows it. */
    internal val chat: Chat?
        get() = sessions.current?.takeUnless(Room::isNew)?.let { home.chats.open(workspaceId, it.id) }

    /** How many places on the screen show something of the changes. */
    internal var changesFollowed: Int = 0

    private val turns = TurnChangesReader()

    // For the frame of the session.

    /** Opens the menu of all sessions. Null where it would hold nothing but the one on screen. */
    public val onSessions: (() -> Unit)?
        get() {
            val count = sessions.open.orEmpty().size + sessions.closed.size
            return if (count > 1 || sessions.rights.canStart) ({ open(DeskMenu.Sessions) }) else null
        }

    /** Opens the menu of the one on screen. */
    public val onMore: (() -> Unit)? get() = if (workspace == null) null else ({ open(DeskMenu.More) })

    /** Nothing below can be reached. */
    public val isCovered: Boolean
        get() =
            opened.pages.isNotEmpty() ||
                opened.sheet != null ||
                opened.menu != null ||
                renaming != null ||
                sessions.question != null

    /** The one thing to say below the title. */
    @Composable
    public fun notice(): (@Composable () -> Unit)? {
        val missed =
            chat
                ?.state
                ?.collectAsState()
                ?.value
                ?.failure
        return sessionNotice(
            notices = notices,
            rooms = sessions,
            connection = connection,
            isMissed = missed != null,
            rights = rights,
            actions =
                remember(this) {
                    SessionNoticeActions(
                        onTryAgain = { scope.launch { chat?.refresh() } },
                        onUndo = rooms::undo,
                        onForgetClosed = rooms::forgetClosed,
                        onForgetRefusal = rooms::forgetRefusal,
                    )
                },
            hasSession = sessions.current != null,
        )
    }

    /** The cards above the message field that are about the workspace. Where one has less room than it needs, it waits. */
    @Composable
    public fun Cards(
        modifier: Modifier = Modifier,
        isAsking: Boolean = false,
    ) {
        val all = around ?: return
        // This weighted slot gets the room left after the title and field have been measured.
        val place =
            modifier.layout { cards, room ->
                val card = cards.measure(room.copy(maxHeight = room.maxHeight / 3))
                layout(card.width, card.height) { card.place(0, 0) }
            }
        val setups by all.setups.collectAsState()
        val setup = setups.singleOrNull()
        if (setup == null) {
            val cards =
                setups.map { key(it) { it.state.collectAsState().value } }.filter {
                    it.needsCard &&
                        (!isAsking || it.run?.state != SetupRun.State.Running)
                }
            RepositorySetups(
                cards,
                ::showSetup,
                { name -> setups.find { it.repository == name }?.let(::trySetup) },
                place,
            )
            return
        }
        val state by setup.state.collectAsState()
        if (isAsking && state.run?.state == SetupRun.State.Running) return
        SetupCard(
            state = state,
            onShow = { showSetup(setup.repository) },
            onRepair = trySetup(setup),
            // Each card in this place leaves that much below itself.
            modifier = Modifier.padding(bottom = 6.dp),
            place = place,
        )
    }

    // For the messages.

    /** What the turn changed that the message [turnId] began. Nothing for one that changed nothing. */
    @Composable
    public fun TurnEnd(
        turnId: String,
        /** Only the last one tells about the pull request, which belongs to the whole branch. */
        isLast: Boolean,
        modifier: Modifier = Modifier,
    ) {
        val chat = chat ?: return
        val transcript =
            chat.state
                .collectAsState()
                .value.transcript
        // It began before the first loaded message.
        val opening = transcript?.opening?.takeIf { it.id == turnId }?.payload
        val payload = transcript?.messages?.find { it.id == turnId }?.payload ?: opening ?: return
        val chatId = chat.address.chatId
        var changes by remember(turnId, payload) { mutableStateOf(turns.known(chatId, turnId, payload)) }
        LaunchedEffect(turnId, payload) { changes = turns.read(chatId, turnId, payload) }
        val turn = changes ?: return
        TurnChangesBox(
            files = turn.files,
            pullRequest = if (isLast) workspace?.turnPullRequest(pull()) else null,
            onChanges = { openChanges(turn) },
            onPullRequest = ::openPullRequest,
            modifier = modifier,
        )
    }

    @Composable
    internal fun merges(): List<Merge> {
        val opened = around ?: return emptyList()
        val place = workspace?.pullRequestPlace() ?: return emptyList()
        val page = opened.pullRequest.collectAsState().value
        val records by opened.merges.collectAsState()
        if (this.opened.pages.isEmpty()) {
            WhileStarted(
                opened,
                page,
                sessions.current?.id,
                place.repository,
                place.known?.number,
                place.known?.state,
            ) {
                launch { opened.refreshMerges(place.repository) }
                if (page != null && place.known?.number != null) {
                    home.isLive.collectLatest { connected ->
                        if (connected) page.refreshMerge()
                    }
                }
            }
        }
        return remember(records, place.repository) {
            records
                .filter {
                    it.repository.equals(
                        place.repository,
                        ignoreCase = true,
                    )
                }.map { Merge(it.number, it.mergedAt) }
        }
    }

    @Composable
    private fun pull(): PullRequestPageState? =
        around
            ?.pullRequest
            ?.collectAsState()
            ?.value
            ?.state
            ?.collectAsState()
            ?.value

    /** For the page of a file while the workspace sleeps. */
    @Composable
    public fun Asleep() {
        around?.let { WorkspaceAsleepPage(it.sleep) }
    }

    internal fun openReview(url: String): Boolean {
        val pages = around?.pullRequests?.value ?: return false
        val repository = pages.keys.firstOrNull { url.matchesReview(it, null) } ?: return false
        val place = workspace?.pullRequestPlace(repository) ?: return false
        val pull = pages[repository]?.state?.value?.pull
        val number = place.known?.number ?: pull?.number
        if (number == null && rights?.mayWrite != true) return false
        if (!url.matchesReview(place.repository, number)) return false
        if (pull != null && !url.matchesReview(pull.repository, pull.number)) return false
        openPullRequestFor(repository, url)
        return true
    }

    public fun openWorkspaceStatus(): Unit = openPullRequestFor(null)

    public fun openPullRequest(): Unit = openWorkspaceStatus()

    internal fun openPullRequestFor(
        repository: String?,
        link: String? = null,
    ) {
        visit.begin(sessions.current?.id)
        visit.repository = repository
        open(DeskPage.PullRequest, link)
    }

    internal fun openComment(tile: TileContent.Comment) {
        val source = tile.source
        if (source == null || around?.pullRequests?.value?.get(source.repository.lowercase()) == null) {
            tile.url?.takeIf { it.startsWith("https://") }?.let(::browse)
            return
        }
        openPullRequestFor(source.repository)
        visit.target =
            CommentLink(source.repository, source.number, tile.id, tile.url, attached = true, tile = tile)
    }

    /** All changes of the branch, or first the ones of one [turn]. */
    public fun openChanges(turn: TurnChanges? = null) {
        val repository = visit.repository.takeIf { opened.pages.lastOrNull() == DeskPage.PullRequest }
        around?.changes?.open(turn, repository = repository, fromReview = DeskPage.PullRequest in opened.pages)
        open(DeskPage.Changes)
    }

    // What opens and closes.

    internal fun open(menu: DeskMenu) {
        phone.focus.clearFocus()
        opened.menu = menu
    }

    internal fun showSetup(repository: String?) {
        opened.repository = repository
        open(DeskSheet.SetupOutput)
    }

    internal fun open(sheet: DeskSheet) {
        phone.focus.clearFocus()
        opened.sheet = sheet
    }

    internal fun open(
        page: DeskPage,
        reviewLink: String? = null,
    ) {
        if (page == DeskPage.PullRequest) opened.reviewLink = reviewLink
        phone.focus.clearFocus()
        opened.sheet = null
        opened.pages = opened.pages - page + page
    }

    internal fun closePage() {
        if (opened.pages.lastOrNull() == DeskPage.PullRequest) visit.clear()
        if (visit.filesFromOverview) {
            visit.repository = null
            visit.filesFromOverview = false
        }
        opened.pages = opened.pages.dropLast(1)
    }

    /** Back to the session, whatever is open. */
    internal fun closeAll() {
        opened.menu = null
        opened.sheet = null
        visit.clear()
        opened.pages = emptyList()
    }

    internal fun show(
        room: Room,
        messageId: String? = null,
    ) {
        closeAll()
        rooms.show(room.id)
        if (messageId != null) requests.goTo?.invoke(room.id, messageId)
    }

    internal fun start() {
        closeAll()
        rooms.start()
    }

    // What the person asks for.

    internal fun repair(setup: Setup): (() -> Unit)? {
        val workspace = around ?: return null
        val assign = assignment(setup) ?: return null
        return {
            workspace.carryOut {
                assign()
                if (setup.state.value.repair == SetupState.Repair.Given && opened.sheet == DeskSheet.SetupOutput &&
                    opened.repository == setup.repository
                ) {
                    opened.sheet = null
                }
            }
        }
    }

    /** Capture the visible chat before either an output read or an older worker's refusal. */
    private fun assignment(setup: Setup): (suspend () -> Unit)? {
        val send = requests.send ?: return null
        val id = sessions.current?.id ?: return null
        return {
            setup.repair(id, { rooms.state.value.run { if (isGone) null else room(id) } }) { job ->
                send(id, job)
            }
        }
    }

    private fun trySetup(setup: Setup): (() -> Unit)? {
        val from =
            setup.state.value.run
                ?.startedAt ?: return null
        val workspace = around ?: return null
        val assign = assignment(setup) ?: return null
        return { workspace.carryOut { setup.rerun(from, assign) } }
    }

    /** Null where nothing can be sent. */
    internal val createPullRequest: (() -> Unit)?
        get() = around?.changes?.let(::createFor)

    internal fun createFor(reader: build.zeros.core.changes.WorkspaceChanges): (() -> Unit)? {
        val send = requests.send ?: return null
        val around = around ?: return null
        val checkout = reader.state.value.checkout ?: return null
        return {
            // The server takes a while, and the person can be somewhere else by then.
            val asked = sessions.current
            around.carryOut {
                reader.createPullRequest(checkout) { job ->
                    send(agentSession(asked?.let { sessions.room(it.id) }), job)
                }
            }
        }
    }

    internal fun fixCheckout(pull: PullRequestDetails?): Checkout? {
        if (pull?.fix == null || pull.inMergeQueue || requests.send == null || rights?.mayWrite != true) return null
        val room = sessions.current ?: return null
        if (room.isClosed || (room.isNew && room.last == null && room.agent == null)) return null
        return workspace?.checkoutFor(pull.repository)?.takeIf {
            it.branch == pull.branch && it.baseBranch == pull.base
        }
    }

    internal fun fix(
        page: ReviewPage,
        fix: PullRequestFix,
    ) {
        val around = around ?: return
        val send = requests.send ?: return
        val room =
            rooms.state.value.current
                ?.takeUnless { it.isClosed } ?: return
        val seen = page.state.value.pull ?: return
        if (seen.fix !== fix || isAgentWorking || page.state.value.isLoading) return
        val repository = seen.repository
        val checkout = fixCheckout(seen) ?: return
        val several = workspace?.repositories.orEmpty().size > 1

        fun current(): Boolean {
            val state = page.state.value
            val latest = state.pull ?: return false
            val session = rooms.state.value.current
            return around.pullRequests.value[repository.lowercase()] === page &&
                !state.isViewOnly && !state.isMissed && !state.isLoading && state.failure == null &&
                latest.revision == seen.revision && latest.fix == fix && fixCheckout(latest) == checkout &&
                session?.id == room.id && !session.isClosed && !session.isAtWork && !isAgentWorking
        }

        closeAll()
        around.carryOut {
            around.changes.giveFix(checkout, home.viewerId, seen.number, prepare = {
                val instructions = around.instructions.forRepository(repository)
                val job = fix.job(instructions.resolveConflicts(), instructions.fixErrors())
                if (!room.isNew && !rooms.refresh()) return@giveFix null
                page.refresh()
                if (!current()) return@giveFix null
                if (several) {
                    val target = checkout.path?.let { " at $it" }.orEmpty()
                    job.copy(text = "Repository: $repository$target, branch ${checkout.branch}\n\n${job.text}")
                } else {
                    job
                }
            }) { job -> current() && send(room.id, job) }
        }
    }

    /** Shows what became of a job. The phone can have been turned since the person asked for it. */
    internal fun tell(outcome: JobOutcome) {
        around?.changes?.forgetOutcome()
        if (outcome.createsPullRequest &&
            opened.pages.any { it == DeskPage.Changes || it == DeskPage.PullRequest }
        ) {
            closeAll()
        }
        if (!outcome.isGiven) notices.say(SessionNotice.NotGiven)
    }

    /** The details say why something of the menu didn't happen. */
    internal fun openMissed() {
        around?.details?.forgetMissed()
        // Somebody else can have brought it back by then.
        if (rights?.isArchived == true) open(DeskSheet.Details)
    }

    /** The one on screen works on it, where it still can. */
    private fun agentSession(room: Room? = sessions.current): String =
        room?.takeUnless { it.isClosed }?.id ?: rooms.start()

    internal fun copy(text: String) {
        copyText(phone.context, text)?.let(notices::say)
    }

    /** Copies or shares the session on screen. The phone may have to read all of it first. */
    internal fun askFor(use: TranscriptUse) {
        val chat = chat ?: return
        around?.transcript?.ask(chat, sessions.current?.title, use)
    }

    /** Carries out what the person wanted with a session that was read. */
    internal fun handOver(read: ReadTranscript) {
        around?.transcript?.forget()
        val text = read.text
        val notice =
            when {
                text == null -> SessionNotice.NotLoaded
                read.use != TranscriptUse.Share -> copyText(phone.context, text)
                else -> shareText(phone.context, text, read.title ?: workspace?.displayName.orEmpty())
            }
        notice?.let(notices::say)
    }

    internal fun browse(url: String) {
        try {
            phone.browser.openUri(url)
        } catch (_: IllegalArgumentException) {
            // This phone has nothing that opens web pages.
        }
    }

    internal fun launch(action: suspend () -> Unit) {
        scope.launch { action() }
    }
}

/** What is known of the workspace now. */
internal class SeenOnDesk(
    val workspace: State<Workspace?>,
    val around: State<OpenWorkspace?>,
    val sessions: State<RoomsState>,
    /** What the agents are at, by session. */
    val agents: State<Map<String, LiveState>>,
    val connection: State<Connection>,
    val links: State<DetailsLinks?>,
    val requests: State<WorkspaceDeskRequests>,
    val drafts: State<Flow<Map<String, UnsentDraft>>>,
)

/** What only this activity can do. */
internal class DeskPhone(
    val context: Context,
    val focus: FocusManager,
    val browser: UriHandler,
)

private const val IN_BETWEEN = "in-between-messages"

internal enum class DeskMenu { Sessions, More, Share }

internal fun String.matchesReview(
    repository: String,
    number: Int?,
): Boolean {
    val address = substringBefore('#').substringBefore('?').removeSuffix("/")
    val requested = address.substringAfterLast('/').toIntOrNull()?.takeIf { it > 0 } ?: return false
    return (number == null || number == requested) &&
        address.equals("https://github.com/$repository/pull/$requested", ignoreCase = true)
}

internal enum class DeskPage { Sessions, Changes, PullRequest }

internal enum class DeskSheet { Details, SetupOutput, Messages }

/** What is open. Pages, sheets and a name that is being written are open again after the phone was turned, or the app was closed by Android. */
@Stable
internal class OpenedOnDesk(
    pages: List<DeskPage> = emptyList(),
    reviewLink: String? = null,
    sheet: DeskSheet? = null,
    repository: String? = null,
    renaming: String? = null,
) {
    var menu: DeskMenu? by mutableStateOf(null)

    /** The ID of the session whose new name is being written. */
    var renaming: String? by mutableStateOf(renaming)

    var reviewLink: String? by mutableStateOf(reviewLink)

    /** The last one is on top. */
    var pages: List<DeskPage> by mutableStateOf(pages)
    var sheet: DeskSheet? by mutableStateOf(sheet)
    var repository: String? by mutableStateOf(repository)

    companion object {
        val Saver: Saver<OpenedOnDesk, Any> =
            listSaver(
                save = { opened ->
                    val sheet = opened.sheet?.name
                    val name = opened.repository?.takeIf { opened.sheet == DeskSheet.SetupOutput }
                    listOf(if (name == null) sheet else "$sheet:$name", opened.renaming) +
                        opened.pages.map {
                            if (it == DeskPage.PullRequest) opened.reviewLink ?: it.name else it.name
                        }
                },
                restore = { names ->
                    val pages = names.drop(2).filterNotNull()
                    val link = pages.firstOrNull { it.startsWith("https://", ignoreCase = true) }
                    OpenedOnDesk(
                        pages = pages.map { if (it == link) DeskPage.PullRequest else DeskPage.valueOf(it) },
                        reviewLink = link,
                        sheet = names[0]?.substringBefore(':')?.let(DeskSheet::valueOf),
                        repository = names[0]?.substringAfter(':', "")?.ifEmpty { null },
                        renaming = names[1],
                    )
                },
            )
    }
}

/** The desk of the workspace that is open in a session's screen. */
@Composable
public fun rememberWorkspaceDesk(
    home: OrganizationHome,
    workspaceId: String,
    connection: Connection,
    /** Null as long as nobody knows where this organization is on the web. */
    links: DetailsLinks?,
    requests: WorkspaceDeskRequests,
    /** What the person has written in the workspace and not sent, by the session. Has to stay the same one. */
    drafts: Flow<Map<String, UnsentDraft>>,
): WorkspaceDesk {
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val browser = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    val opened = rememberSaveable(workspaceId, saver = OpenedOnDesk.Saver) { OpenedOnDesk() }
    val visit = rememberSaveable(workspaceId, saver = PullVisit.Saver) { PullVisit() }
    val textSize = rememberSaveable(saver = FileTextSize.Saver) { FileTextSize() }
    val workspace = remember(home, workspaceId) { home.workspace(workspaceId) }.collectAsState(initial = null)
    val isKnown = workspace.value != null
    // It stays the same one, whatever is new about the workspace.
    val around =
        remember(home, workspaceId, isKnown) { workspace.value?.let(home.workspaces::open) }
    val seen =
        SeenOnDesk(
            workspace = workspace,
            around = rememberUpdatedState(around),
            sessions =
                home.rooms
                    .open(workspaceId)
                    .state
                    .collectAsState(),
            agents =
                remember(home, workspaceId) { home.agents(workspaceId) }.collectAsState(initial = emptyMap()),
            connection = rememberUpdatedState(connection),
            links = rememberUpdatedState(links),
            requests = rememberUpdatedState(requests),
            drafts = rememberUpdatedState(drafts),
        )
    val desk =
        remember(home, workspaceId, context, focus, browser) {
            WorkspaceDesk(
                home = home,
                workspaceId = workspaceId,
                seen = seen,
                opened = opened,
                visit = visit,
                notices = SessionNotices(scope) { noticeTime(context, it) },
                scope = scope,
                phone = DeskPhone(context, focus, browser),
                textSize = textSize,
            )
        }
    DisposableEffect(desk) { onDispose(desk.observeDisplay()) }
    if (around != null) {
        val setups by around.setups.collectAsState()
        WhileStarted(setups) { for (setup in setups) launch { setup.stayCurrent() } }
        WhileStarted(around, desk) {
            around.transcript.read
                .filterNotNull()
                .collect(desk::handOver)
        }
        WhileStarted(around, desk) {
            around.changes.outcome
                .filterNotNull()
                .collect(desk::tell)
        }
        WhileStarted(around, desk) {
            around.details.missed
                .filterNotNull()
                .collect { desk.openMissed() }
        }
        val activity = LocalActivity.current
        DisposableEffect(around, activity) {
            onDispose { if (activity?.isChangingConfigurations != true) around.transcript.forget() }
        }
    }
    return desk
}
