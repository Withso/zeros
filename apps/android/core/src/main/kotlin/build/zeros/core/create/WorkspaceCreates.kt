package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.changes.computer
import build.zeros.core.changes.mainRepository
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.TileState
import build.zeros.core.link.WorkspaceLinks
import build.zeros.core.send.ChatSenders
import build.zeros.core.send.SendQueue
import build.zeros.core.send.SubmittedDraft
import build.zeros.core.send.changeFrom
import build.zeros.core.send.options
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException
import java.time.Clock
import java.util.UUID
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext

/** One owner per organization. Its scope lives as long as delivery for this account. */
public class WorkspaceCreates internal constructor(
    private val account: AccountKey,
    private val organizationId: String,
    client: CloudClient,
    private val saved: SavedCreates,
    private val online: StateFlow<Boolean>,
    private val scope: CoroutineScope,
    private val clock: Clock,
    private val drafts: Drafts,
    computer: (Workspace) -> WorkspaceComputer,
    private val encoding: CoroutineContext = EmptyCoroutineContext,
    private val arrived: (MadeWorkspace) -> Unit,
) {
    public constructor(
        account: AccountKey,
        organizationId: String,
        client: CloudClient,
        saved: SavedCreates,
        online: StateFlow<Boolean>,
        scope: CoroutineScope,
        senders: ChatSenders,
        drafts: Drafts,
        links: WorkspaceLinks,
        clock: Clock = Clock.systemUTC(),
        onCreated: (MadeWorkspace) -> Unit = {},
    ) : this(
        account,
        organizationId,
        client,
        saved,
        online,
        scope,
        clock,
        drafts,
        { workspace -> links.open(workspace.id).computer { workspace.mainRepository } },
        Dispatchers.Default,
        { made ->
            onCreated(made)
            senders.open(made.workspace.id, made.chat.chatId)
        },
    )

    private val lane = Mutex()
    private var revision: String? = null
    private val mutable = MutableStateFlow<CreateState?>(null)
    public val state: StateFlow<CreateState?> = mutable.asStateFlow()
    private val storage = MutableStateFlow(false)
    public val storageFailed: StateFlow<Boolean> = storage.asStateFlow()
    private val runner = CreateRunner(client, account, organizationId, online, clock, state, computer, ::update)
    private val restoring =
        scope.launch {
            while (true) {
                try {
                    val row = saved.creations(account)[organizationId.lowercase()]
                    val read =
                        row?.let { withContext(encoding) { it.stateFor(account, organizationId) } }
                            ?: CreateState(CreateDraft(organizationId))
                    revision = row?.revision
                    mutable.value = read
                    storage.value = false
                    read.pending.values
                        .filter { it.active || (it.stage == CreateStage.Unknown && !it.stopped) }
                        .forEach(::run)
                    break
                } catch (_: IOException) {
                    storage.value = true
                }
                delay(5000)
            }
        }

    public suspend fun restored(): Unit = restoring.join()

    public suspend fun edit(change: (CreateDraft) -> CreateDraft): Boolean =
        write { before ->
            val draft = change(before.draft)
            require(
                draft.organizationId == organizationId &&
                    (draft.project == null || draft.project.organizationId == organizationId),
            )
            val same = draft.project == before.draft.project && draft.starts == before.draft.starts
            before.copy(
                draft = draft.copy(revision = before.draft.revision + 1),
                problem = before.problem?.takeIf { same },
                branch = before.branch?.takeIf { same },
                repository = before.repository?.takeIf { same },
            )
        }

    public suspend fun submit(
        draft: CreateDraft,
        withoutSending: Boolean = false,
        visible: Boolean = false,
    ): String? {
        var submitted: PendingCreate? = null
        val stored =
            write { before ->
                if (draft !== before.draft || draft.project == null ||
                    (!withoutSending && !draft.field.sendable)
                ) {
                    return@write null
                }
                val body = withContext(encoding) { WireJson.encodeToString(draft.request(withoutSending)) }
                val now = clock.millis()
                val cleared =
                    draft.copy(
                        field = Draft(choice = draft.field.choice),
                        revision = draft.revision + 1,
                        origin = null,
                        sharedTiles = emptyList(),
                    )
                val item =
                    PendingCreate(
                        id = newId(),
                        startedAt = now,
                        visible = visible,
                        selection = cleared,
                        field = if (withoutSending) draft.field else cleared.field,
                        messages =
                            if (withoutSending) {
                                emptyList()
                            } else {
                                listOf(
                                    CreateMessage(newId(), draft.field, now),
                                )
                            },
                        stage = firstStage(),
                        body = body,
                        key = before.refusedKey?.takeIf { before.refusedBody == body } ?: newId(),
                    )
                submitted = item
                before.with(item).copy(
                    draft = cleared,
                    problem = null,
                    branch = null,
                    repository = null,
                    refusedKey = null,
                    refusedBody = null,
                    recent = (listOf(draft.project.key) + before.recent).distinct().take(8),
                )
            }
        return submitted?.takeIf { stored }?.also(::run)?.id
    }

    /** A failure on screen stays there even if the organization draft is still empty. */
    public suspend fun showing(
        id: String,
        visible: Boolean,
    ): Boolean =
        write { before ->
            val item = before.pending[id] ?: return@write null
            before.with(item.copy(visible = visible))
        }

    public suspend fun recoverDraft(
        id: String,
        explicit: Boolean,
    ): Boolean = write { it.recover(id, explicit) }

    /** False leaves the edit with the caller. If made[id] won the race, apply it once to that chat's draft. */
    public suspend fun editPending(
        id: String,
        change: (Draft) -> Draft,
    ): Boolean =
        write { before ->
            val item = before.pending[id] ?: return@write null
            before.with(item.copy(field = change(item.field)))
        }

    public suspend fun send(
        id: String,
        field: Draft,
    ): Boolean =
        write { before ->
            val item = before.pending[id] ?: return@write null
            if (item.stopped || item.stage == CreateStage.Failed) return@write null
            if (field !== item.field || !field.sendable || item.messages.size >= SendQueue.LIMIT) return@write null
            val agent =
                item.messages
                    .firstOrNull()
                    ?.field
                    ?.choice
                    ?.agent
            if (agent != null && field.choice?.agent != agent) return@write null
            val message = CreateMessage(newId(), field, clock.millis())
            before.with(item.copy(messages = item.messages + message, field = Draft(choice = field.choice)))
        }

    public suspend fun stop(id: String): Boolean {
        var stopped: PendingCreate? = null
        val stored =
            write { before ->
                val item =
                    before.pending[id]?.takeIf { it.active || it.stage == CreateStage.Unknown } ?: return@write null
                if (item.stopped) return@write null
                val stage =
                    when {
                        !item.dispatched -> CreateStage.Stopped
                        item.workspaceId == null -> CreateStage.Unknown
                        else -> CreateStage.Checking
                    }
                val next =
                    item.copy(
                        stage = stage,
                        attempt = item.attempt + 1,
                        stopped = true,
                        stopRequested = item.dispatched,
                    )
                stopped = next
                before.with(next)
            }
        stopped?.takeIf { stored && it.active }?.let(::run)
        return stored
    }

    public suspend fun retry(id: String): Boolean {
        var next: PendingCreate? = null
        val stored =
            write { before ->
                val item = before.pending[id]?.takeUnless { it.active } ?: return@write null
                if (item.problem == CreateProblem.Archived || item.problem == CreateProblem.Deleted) return@write null
                if (item.stopped && !item.nothingMade) {
                    val check = item.copy(stage = CreateStage.Checking, attempt = item.attempt + 1)
                    next = check
                    return@write before.with(check)
                }
                // Only explicit Create again can replace a terminal workspace with a permanent receipt.
                val retry =
                    item.copy(
                        stage = firstStage(),
                        attempt = item.attempt + 1,
                        problem = null,
                        key = if (item.terminal) newId() else item.key,
                        startedAt = if (item.terminal) clock.millis() else item.startedAt,
                        workspaceId = item.workspaceId?.takeUnless { item.terminal },
                        dispatched =
                            item.dispatched && !item.terminal &&
                                (item.workspaceId != null || item.stage != CreateStage.Failed),
                        stopped = false,
                        stopRequested = false,
                        mayHaveReceipt = item.mayHaveReceipt && !item.terminal && item.stage != CreateStage.Failed,
                        targetSet = item.targetSet && !item.terminal,
                        terminal = false,
                        uncertain = item.uncertain && !item.terminal,
                        repository = null,
                        branch = null,
                        retryStart = item.workspaceId != null && !item.terminal && item.stage != CreateStage.Unknown,
                        unreadableSubmoduleCount = item.unreadableSubmoduleCount?.takeUnless { item.terminal },
                    )
                next = retry
                before.with(retry)
            }
        next?.takeIf { stored }?.let(::run)
        return stored
    }

    private fun firstStage() = if (online.value) CreateStage.Creating else CreateStage.Waiting

    private fun run(item: PendingCreate) {
        scope.launch { runner.run(item) }
    }

    private suspend fun write(change: suspend (CreateState) -> CreateState?): Boolean {
        restored()
        return lane.withLock {
            if (!scope.isActive) return@withLock false
            val before = state.value ?: return@withLock false
            val after = change(before) ?: return@withLock false
            save(after)
        }
    }

    private suspend fun update(
        item: PendingCreate,
        change: suspend (CreateState, PendingCreate) -> CreationChange,
    ): Boolean {
        while (true) {
            lane.withLock {
                val before = checkNotNull(state.value)
                val latest = before.pending[item.id]?.takeIf { it.attempt == item.attempt } ?: return false
                val result = withContext(encoding) { change(before, latest) }
                if (result.state == before) return true
                if (save(result.state, result.transfer, latest.field)) return true
                // Revalidate the workspace before trying delivery again. Other replies only need another write.
                if (result.transfer != null) return false
            }
            delay(5000)
        }
    }

    private suspend fun save(
        next: CreateState,
        transfer: CreateTransfer? = null,
        field: Draft = Draft(),
    ): Boolean {
        val row = withContext(encoding) { SavedCreation(newId(), WireJson.encodeToString(next.copy(owner = account))) }
        // Cancellation between SQLite commit and publication must never leave an old owner able to deliver again.
        return withContext(NonCancellable) {
            val ok =
                try {
                    if (transfer == null) {
                        saved.saveCreation(account, organizationId, revision, row, null)
                    } else {
                        val chat = transfer.made.chat
                        drafts.exchange(chat, field) { rest ->
                            val change =
                                withContext(encoding) {
                                    transfer.queue.changeFrom(SendQueue(), submitted = SubmittedDraft(rest))
                                }
                            saved.saveCreation(account, organizationId, revision, row, CreateDelivery(chat, change))
                        } != null
                    }
                } catch (_: IOException) {
                    false
                }
            storage.value = !ok
            if (ok) {
                revision = row.revision
                mutable.value = next
                if (transfer != null) arrived(transfer.made)
            }
            ok
        }
    }
}

internal class CreationChange(
    val state: CreateState,
    val transfer: CreateTransfer? = null,
)

internal class CreateTransfer(
    val made: MadeWorkspace,
    val queue: SendQueue,
)

internal fun CreateState.with(item: PendingCreate) = copy(pending = pending + (item.id to item))

internal fun newId(): String = UUID.randomUUID().toString()

private val Draft.sendable: Boolean get() =
    !isEmpty && choice?.options != null && tiles.size <= AttachmentPolicy.MAX_COUNT &&
        tiles.none { it.state.isFaulty || it.state == TileState.Failed }
