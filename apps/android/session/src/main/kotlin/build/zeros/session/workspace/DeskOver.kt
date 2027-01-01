package build.zeros.session.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.clearAndSetSemantics
import build.zeros.core.changes.Comparison
import build.zeros.core.changes.FileChange
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.checkout
import build.zeros.core.home.Connection
import build.zeros.core.home.OpenWorkspace
import build.zeros.core.known
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.ConflictFiles
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestFix
import build.zeros.core.pulls.PullRequestRevision
import build.zeros.core.pulls.details
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.rooms.Details
import build.zeros.core.rooms.DetailsChange
import build.zeros.core.rooms.DetailsProgress
import build.zeros.core.rooms.DetailsRepository
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.WrittenMessages
import build.zeros.core.transcripts.TranscriptUse
import build.zeros.design.ZerosBack
import build.zeros.session.WhileStarted
import build.zeros.session.newchat.LocalNewChats
import build.zeros.session.otherName
import kotlinx.coroutines.delay
import java.time.ZonedDateTime
import build.zeros.core.pulls.PullRequestPage as CorePullRequestPage

/** Everything that is open on the desk, over the whole screen. Back closes one after the other. */
@Composable
public fun WorkspaceDesk.Over() {
    val pages = opened.pages
    val top = pages.lastOrNull()
    val status = top == DeskPage.PullRequest || top == DeskPage.Changes
    val comments = remember(this, top, visit.repository) { PullCommentActions(this) }
    val pagesContent = @Composable {
        ZerosBack(
            current = Layer(top),
            behind = if (top == null) null else Layer(pages.getOrNull(pages.size - 2)),
            onBack = ::closePage,
            isEnabled = opened.menu == null && opened.sheet == null,
            isMoving = !status,
        ) { layer ->
            // Nothing stands for the session, which shows through.
            layer.page?.let {
                // What isn't a button here must not reach the session below.
                Box(Modifier.pointerInput(Unit) {}) { Page(it, comments) }
            }
        }
    }
    if (status) {
        val changes =
            around
                ?.changes
                ?.state
                ?.collectAsState()
                ?.value
        val pagesByRepo =
            around
                ?.pullRequests
                ?.collectAsState()
                ?.value
                .orEmpty()
        val page = pagesByRepo[visit.repository?.lowercase()] ?: pagesByRepo.values.firstOrNull()
        val state = page?.state?.collectAsState()?.value
        val compact =
            top == DeskPage.PullRequest && pagesByRepo.size == 1 &&
                state?.failure == PullRequestFailure.NotFound && changes?.files != null
        StatusSheet(
            ::closeAll,
            compact = compact,
            expanded = top == DeskPage.Changes || comments.opensComment,
            several = pagesByRepo.size > 1 && visit.repository == null,
        ) {
            Box(if (comments.isChoosing) Modifier.clearAndSetSemantics {} else Modifier) {
                pagesContent()
            }
        }
        // The comment reader and chat picker need the window, not the visible fraction of the status sheet.
        if (top == DeskPage.PullRequest && page != null && state != null &&
            (pagesByRepo.size == 1 || visit.repository != null)
        ) {
            val actions = remember(this, page) { PageActions(this, page) }
            val reading = comments.reading
            val rows = commentRows(state, reading, comments, actions)
            CommentOver(reading.active.takeUnless { state.isViewOnly }, reading, rows, actions::open)
            comments.Over(state)
        }
    } else {
        pagesContent()
    }
    Menus()
    Sheets()
    Questions()
}

private data class Layer(
    val page: DeskPage?,
)

@Composable
private fun WorkspaceDesk.Page(
    page: DeskPage,
    comments: PullCommentActions,
) {
    val around = around ?: return
    when (page) {
        DeskPage.Sessions -> SessionsPage(around)
        DeskPage.Changes -> Changes(around)
        DeskPage.PullRequest -> PullRequest(around, comments)
    }
}

@Composable
private fun WorkspaceDesk.SessionsPage(around: OpenWorkspace) {
    val found by around.search.state.collectAsState()
    val drafts by this.drafts.collectAsState(emptyMap())
    val newChats = LocalNewChats.current
    val actions =
        remember(this, around, newChats) {
            ChatsActions(
                onOpen = newChats?.let { it::show } ?: ::show,
                onNew = newChats?.let { it::start } ?: ::start,
                onRefresh = { launch { rooms.refresh() } },
                onSearch = around.search::ask,
                onSearchAgain = around.search::again,
                follow = rooms::follow,
            )
        }
    ChatsPage(
        workspace = workspace?.displayName.orEmpty(),
        state = sessions,
        search = found,
        connection = connection,
        now = rememberNow(),
        actions = actions,
        onBack = ::closePage,
        drafts = drafts,
    )
}

@Composable
private fun WorkspaceDesk.Changes(around: OpenWorkspace) {
    val workspace = workspace ?: return
    val pages by around.pullRequests.collectAsState()
    val repository = visit.repository.takeIf { DeskPage.PullRequest in opened.pages }
    val place = workspace.pullRequestPlace(repository)
    val review = place?.let { pages[it.repository.lowercase()] }
    if (place == null && visit.repository != null && DeskPage.PullRequest in opened.pages) {
        LaunchedEffect(visit.repository) { closePage() }
        return
    }
    if (place?.known?.state == "merged") {
        // The first read in the chat may have failed before it learned the merged head.
        review?.let { page ->
            WhileStarted(page) {
                if (page.state.value.pull
                        ?.mergedAt == null
                ) {
                    page.refresh()
                }
            }
        }
    }
    if (restoringTurnFile(around.changes, workspace, repository)) return
    FollowChanges(around, isPage = true, repository = repository)
    val current = chat
    val transcript =
        current
            ?.state
            ?.collectAsState()
            ?.value
            ?.transcript
    LaunchedEffect(current, transcript) {
        if (current != null && transcript != null) {
            around.changes.latest(current.address.chatId, transcript)
        }
    }
    val changes by around.changes.state.collectAsState()
    var publishedPath by rememberSaveable(review) { mutableStateOf<String?>(null) }
    var cached by rememberSaveable(around, changes.checkout) { mutableStateOf(false) }
    // Sleep must not replace an open branch list with the published diff, even after Back from a file.
    if (!cached && publishedPath == null && changes.wakefulness == Wakefulness.Awake &&
        changes.comparison == Comparison.WholeBranch && changes.files != null
    ) {
        SideEffect { cached = true }
    }
    val sleeping = changes.wakefulness == Wakefulness.Asleep || changes.wakefulness == Wakefulness.Closed
    if (review != null && (sleeping || publishedPath != null) && (!cached || changes.files == null) &&
        changes.comparison == Comparison.WholeBranch && changes.file == null
    ) {
        val state by review.state.collectAsState()
        val online = connection != Connection.Offline
        if (!state.isViewOnly && online) WhileStarted(review, connection) { review.stayCurrent() }
        if (state.pull != null && !state.isViewOnly) {
            val start = if (rights?.mayStart == true && online) around.sleep::start else null
            ReviewChanges(
                review,
                state,
                online,
                publishedPath,
                { publishedPath = it },
                if (changes.files != null) ({ cached = true }) else null,
                textSize,
                start,
                ::closePage,
            )
            return
        }
    }
    ChangesScreen(
        opened = around,
        workspace = workspace,
        textSize = textSize,
        fromReview = DeskPage.PullRequest in opened.pages,
        onCreatePullRequest = createPullRequest,
        onCopy = ::copy,
        onLink = ::browse,
        onBack = ::closePage,
    )
}

/** Reads what changed as long as this is there. The page fades away while what comes after it is there already. */
@Composable
private fun WorkspaceDesk.FollowChanges(
    around: OpenWorkspace,
    isPage: Boolean = false,
    repository: String? = null,
) {
    DisposableEffect(around, repository) {
        changesFollowed++
        if (isPage) around.changes.reopen(repository) else around.changes.open(repository = repository)
        onDispose {
            changesFollowed--
            val isPageNext = !isPage && DeskPage.Changes in opened.pages
            if (changesFollowed == 0 && !isPageNext) around.changes.close()
        }
    }
}

@Composable
private fun WorkspaceDesk.PullRequest(
    around: OpenWorkspace,
    comments: PullCommentActions,
) {
    val pages by around.pullRequests.collectAsState()
    if (pages.size > 1 && (visit.repository == null || visit.fromOverview)) {
        val back = {
            visit.repository = null
            visit.fromOverview = false
        }
        ZerosBack(
            current = visit.repository != null,
            behind = false.takeIf { visit.fromOverview },
            onBack = back,
        ) { detail ->
            if (detail) Review(around, pages, comments) else Repositories(around, pages)
        }
    } else {
        Review(around, pages, comments)
    }
}

@Composable
private fun WorkspaceDesk.Review(
    around: OpenWorkspace,
    pages: Map<String, CorePullRequestPage>,
    comments: PullCommentActions,
) {
    val repository = visit.repository
    val page = if (repository == null) pages.values.firstOrNull() else pages[repository.lowercase()]
    val link = opened.reviewLink
    val snapshot = page?.state?.collectAsState()?.value
    val state =
        if (snapshot?.isViewOnly == true) {
            snapshot.copy(pull = workspace?.pullRequestPlace(repository)?.details())
        } else {
            snapshot
        }
    val pull = state?.pull
    // The ordinary workspace page follows a replacement. A link is to one particular review, even after rotation.
    if (link != null && (
            state == null || (pull == null && state.failure != null) ||
                (pull != null && !link.matchesReview(pull.repository, pull.number))
        )
    ) {
        LaunchedEffect(link) {
            if (opened.pages.lastOrNull() == DeskPage.PullRequest && opened.reviewLink == link) {
                closePage()
                browse(link)
            }
        }
        return
    }
    if (page == null) {
        LaunchedEffect(Unit) { closePage() }
        return
    }
    if (state == null) return
    val changes by around.changes.state.collectAsState()
    val conflicts =
        remember(changes.files, changes.checkout, pull) {
            changes.files
                ?.takeIf {
                    val origin = changes.checkout
                    origin != null && pull != null && origin.repository.equals(pull.repository, true) &&
                        origin.branch == pull.branch && origin.baseBranch == pull.base
                }?.files
                ?.filter { it.change.known == FileChange.Conflicted }
                ?.map { it.path }
                ?.ifEmpty { null }
        }
    val revision = state.pull?.takeIf { it.hasConflicts }?.revision
    var preview by remember(page, revision) { mutableStateOf<ConflictFiles?>(null) }
    WhileStarted(page) { page.stayCurrent { comments.hasRead = true } }
    DisposableEffect(page) {
        // The page is also gone from the screen for a moment when the phone is turned.
        onDispose { if (DeskPage.PullRequest !in opened.pages) page.close() }
    }
    if (state.pull?.hasConflicts == true && opened.pages.lastOrNull() == DeskPage.PullRequest) {
        if (revision != null) {
            WhileStarted(page, revision, changes.wakefulness) {
                preview = page.conflicts(revision)
                // The branch may have entered a conflict since the file list was read.
                if (preview == null && changes.wakefulness == Wakefulness.Awake) around.changes.refresh()
            }
        }
    }
    if (!state.isViewOnly) FollowChanges(around, repository = repository)
    val progress by around.details.state.collectAsState()
    PullRequestPage(
        state = state,
        nested = visit.fromOverview,
        comments = comments,
        changes = changes.takeIf { it.checkout?.repository.equals(repository ?: workspace?.repository, true) },
        offline = connection == Connection.Offline,
        onCreate = createPullRequest.takeIf { rights?.mayWrite == true },
        onReady = page::markReady,
        onArchive =
            if (rights?.mayArchive == true && progress.running == null) {
                (
                    {
                        workspace?.let { around.details.ask(DetailsChange.Archive, it) }
                        closeAll()
                    }
                )
            } else {
                null
            },
        actions = remember(this, page) { PageActions(this, page) },
        conflictingFiles = preview?.paths ?: conflicts,
        conflictsTruncated = preview?.truncated == true,
        isAgentWorking = isAgentWorking,
        // A job for a workspace that can't work, such as an archived one, would wait where nobody sees it.
        isFixHidden = fixCheckout(pull) == null,
    )
}

private class PageActions(
    private val desk: WorkspaceDesk,
    private val page: CorePullRequestPage,
) : PullRequestActions {
    override fun back() {
        if (desk.visit.fromOverview) {
            desk.visit.repository = null
            desk.visit.fromOverview = false
        } else {
            desk.closePage()
        }
    }

    override fun open(url: String) = desk.browse(url)

    override fun openChanges() = desk.openChanges()

    override suspend fun refresh() = page.refresh()

    override suspend fun log(check: PullRequestCheck): CheckLog = page.log(check)

    override fun merge(
        method: MergeMethod,
        saw: PullRequestRevision,
    ) = page.merge(method, saw)

    override fun fix(fix: PullRequestFix) = desk.fix(page, fix)

    /** The line about it stands below the messages. */
    override fun merged() = desk.closeAll()
}

@Composable
private fun WorkspaceDesk.Menus() {
    val newChats = LocalNewChats.current
    ChatsMenu(
        isOpen = opened.menu == DeskMenu.Sessions,
        state = sessions,
        onClose = { opened.menu = null },
        onOpen = { if (newChats != null) newChats.show(it) else show(it) },
        onNew = newChats?.let { it::start } ?: ::start,
        onAll = { open(DeskPage.Sessions) },
    )

    val around = around
    val changes =
        around
            ?.changes
            ?.state
            ?.collectAsState()
            ?.value
    val isMoreOpen = opened.menu == DeskMenu.More
    if (isMoreOpen && around != null && DeskPage.Changes !in opened.pages) {
        // The number of files is only read while somebody can see it.
        FollowChanges(around)
    }
    val room = sessions.current
    ChatMenu(
        page =
            when (opened.menu) {
                DeskMenu.More -> ChatMenuPage.Chat
                DeskMenu.Share -> ChatMenuPage.Share
                else -> null
            },
        onPage = {
            opened.menu =
                when (it) {
                    ChatMenuPage.Chat -> DeskMenu.More
                    ChatMenuPage.Share -> DeskMenu.Share
                    null -> null
                }
        },
        state = sessions,
        changes =
            changes
                ?.takeIf { it.checkout == workspace?.checkout }
                ?.files
                ?.files
                ?.size,
        canUnarchive = rights?.mayUnarchive == true,
        actions = menuActions(room),
    ) {
        if (room != null) Share(room)
    }
}

@Composable
private fun WorkspaceDesk.menuActions(room: Room?) =
    ChatMenuActions(
        onNew = LocalNewChats.current?.let { it::start } ?: ::start,
        onMessages = if (requests.goTo == null) null else ({ open(DeskSheet.Messages) }),
        onChanges = if (rights?.isViewOnly == true) null else ({ openChanges() }),
        onPullRequest = if (around != null) ::openWorkspaceStatus else null,
        onContext = requests.openContext,
        onTools = requests.openTools.takeIf { rights?.mayReadTools == true },
        onRename = { opened.renaming = room?.id },
        onMarkUnread = { room?.let { rooms.markUnread(it.id) } },
        showsInBetween = showsInBetween,
        onToggleInBetween = ::toggleInBetween,
        onDetails = {
            // What went wrong the last time was said then.
            around?.details?.forget()
            open(DeskSheet.Details)
        },
        onUnarchive = { workspace?.let { around?.details?.ask(DetailsChange.Unarchive, it) } },
        onClose = { room?.let { rooms.close(it.id) } },
    )

@Composable
private fun WorkspaceDesk.Share(room: Room) {
    val link = workspace?.let { links?.chat(it, room.id) }
    val close = { action: () -> Unit ->
        opened.menu = null
        action()
    }
    val state = chat?.state?.collectAsState()?.value
    ShareMenu(
        onBack = { opened.menu = DeskMenu.More },
        onCopyConcise = { close { askFor(TranscriptUse.CopyConcise) } },
        onCopyFull = { close { askFor(TranscriptUse.CopyFull) } },
        onCopyLink = link?.let { { close { copy(it) } } },
        onShare = { close { askFor(TranscriptUse.Share) } },
        hasMessages = state?.transcript?.messageCount != 0,
    )
}

@Composable
private fun WorkspaceDesk.Sheets() {
    val around = around
    val workspace = workspace
    val sheet = opened.sheet
    if (sheet == DeskSheet.Details || sheet == DeskSheet.Messages) {
        LaunchedEffect(home, sheet) { home.refreshMembers() }
    }
    val close = { opened.sheet = null }

    val details = remember(workspace) { workspace?.let { Details.of(it, home.viewerId) } }
    DetailsSheet(
        details = details.takeIf { sheet == DeskSheet.Details },
        maker = if (sheet == DeskSheet.Details) home.otherName(details?.makerId) else null,
        isWorking = isAgentWorking,
        progress =
            around
                ?.details
                ?.state
                ?.collectAsState()
                ?.value ?: DetailsProgress(),
        actions =
            DetailsActions(
                onCopyBranch = ::copy,
                onPullRequest = ::openPullRequest,
                onSetup = ::showSetup,
                onCopyLink = workspace?.let { links?.workspace(it) }?.let { { copy(it) } },
                onChange = { change -> workspace != null && around?.details?.make(change, workspace) == true },
            ),
        onClose = close,
    )

    val setups =
        around
            ?.setups
            ?.collectAsState()
            ?.value
            .orEmpty()
    val selected = setups.find { it.repository == opened.repository }
    // A sheet can lose its content without a dismissal gesture. Release the covered session too.
    val missing =
        when (sheet) {
            DeskSheet.Details -> details == null
            DeskSheet.Messages -> chat == null
            DeskSheet.SetupOutput -> details?.setups?.none { it.repository == opened.repository } != false
            null -> false
        }
    if (missing) LaunchedEffect(sheet) { if (opened.sheet == sheet) close() }
    if (around != null && selected != null) {
        key(selected) {
            val setup by selected.state.collectAsState()
            val isOpen = sheet == DeskSheet.SetupOutput
            if (isOpen) WhileStarted(selected) { selected.followOutput() }
            SetupOutputSheet(
                state = setup.takeIf { isOpen },
                actions =
                    SetupOutputActions(
                        onReadAgain = selected::readAgain,
                        onRepair = repair(selected),
                        onStart = around.sleep::start,
                    ),
                onClose = close,
            )
        }
    }
    Messages(sheet == DeskSheet.Messages, close)
}

@Composable
private fun WorkspaceDesk.Messages(
    isOpen: Boolean,
    onClose: () -> Unit,
) {
    val chat = chat
    var written by remember(home, chat, isOpen) { mutableStateOf(WrittenMessages()) }
    if (isOpen && chat != null) LaunchedEffect(home, chat) { home.yourMessages(chat).collect { written = it } }
    val shown = written.takeIf { isOpen && chat != null }
    YourMessagesSheet(
        written = shown,
        onMessage = { message ->
            onClose()
            if (chat != null) requests.goTo?.invoke(chat.address.chatId, message.id)
        },
        onLoadOlder = {
            // An automatic page load can race a new failure. Only the sheet showing “Try again” can retry it.
            if (shown?.failure != null && chat != null) home.retrySenders(chat)
            chat?.loadOlder()
        },
        onClose = onClose,
    )
}

private fun WorkspaceDesk.openPullRequest(repository: DetailsRepository) {
    openPullRequestFor(repository.repository)
}

@Composable
private fun WorkspaceDesk.Questions() {
    renaming?.let { room ->
        RenameDialog(
            room = room,
            onRename = {
                opened.renaming = null
                rooms.rename(room.id, it)
            },
            onCancel = { opened.renaming = null },
        )
    }
    sessions.question?.let {
        CloseQuestion(
            room = it,
            onClose = { rooms.answer(closes = true) },
            onCancel = { rooms.answer(closes = false) },
            unsent = sessions.unsent,
        )
    }
}

/** Again every minute, for how long ago something was. */
@Composable
private fun rememberNow(): ZonedDateTime {
    var now by remember { mutableStateOf(ZonedDateTime.now()) }
    WhileStarted {
        while (true) {
            now = ZonedDateTime.now()
            delay(MINUTE)
        }
    }
    return now
}

private const val MINUTE = 60_000L
