package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.CutHistory
import build.zeros.core.chat.Transcript
import build.zeros.core.composer.Draft
import build.zeros.core.composer.DraftMove
import build.zeros.core.composer.Drafts
import build.zeros.core.isServerUpdate
import build.zeros.core.known
import build.zeros.core.link.CutRequest
import build.zeros.core.link.LinkProtocol
import build.zeros.core.live.LiveState
import build.zeros.core.send.QueuedMessage.State
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.TurnRecord
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.time.Clock
import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What a [ChatSender] hears about its session from the rest of the app. */
internal class SendSigns(
    /** Null while the server doesn't say, which is never the same as idle. */
    val live: StateFlow<LiveState?>,
    val workspace: StateFlow<Workspace?>,
    val isOnline: StateFlow<Boolean>,
    /** Reads the session and says whether it has the message. Null without an answer. */
    val isInChat: suspend (message: QueuedMessage) -> Boolean?,
    /** Opens the session if it is closed, and says whether it had to. Throws [CloudFailure] if it stays closed. */
    val open: suspend () -> Boolean = { false },
    /** A queued send must not reopen a chat closed while the phone was away. */
    val stillOpen: (suspend () -> Boolean)? = null,
    val foreground: StateFlow<Any?> = MutableStateFlow(null),
    val currentLimit: suspend (Workspace) -> Trouble.UsageLimit? = { null },
    val transcript: suspend () -> Transcript? = { null },
    val lastSeen: () -> TurnRecord? = { null },
    val refreshChat: suspend () -> Unit = {},
)

/**
 * Sends the messages of this phone in one session, one after the other. Each is saved with its exact request before that
 * leaves, and the server takes a request at most once, so closing the app or losing the signal at any moment neither
 * loses a message nor sends it twice. A lost answer is settled only by asking, never by sending again.
 *
 * Everything here runs on the one thread of [scope].
 */
public class ChatSender internal constructor(
    public val chat: ChatAddress,
    private val account: AccountKey,
    private val client: CloudClient,
    private val saved: SavedSends,
    private val signs: SendSigns,
    private val files: MessageFiles,
    /** Takes a message and all after it out of the session, and ends what runs there. Throws [CloudFailure]. */
    private val takeOut: suspend (
        messageId: String,
        history: CutRequest,
        check: suspend (guarded: Boolean) -> Boolean,
    ) -> Boolean,
    /** Without it nothing ever leaves the phone. */
    private val sends: Boolean,
    private val scope: CoroutineScope,
    private val clock: Clock,
    /** The server has it now. */
    private val onArrived: (QueuedMessage) -> Unit = {},
    /** It is in the session for good, or nobody will send it any more. */
    private val onGone: (QueuedMessage) -> Unit = {},
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    private val mutableState = MutableStateFlow(SendState())
    public val state: StateFlow<SendState> = mutableState.asStateFlow()

    private val mutableSentIds = MutableStateFlow<Set<String>?>(null)

    /** The messages sent from this account on this phone. Null during the first local read. */
    public val sentIds: StateFlow<Set<String>?> = mutableSentIds.asStateFlow()

    private var queue = SendQueue()

    /** What is on the disk. */
    private var kept = SendQueue()
    private val isRead = MutableStateFlow(false)
    private val saves = Mutex()
    private var hasEnded = false
    private var sessionDeleted = false
    private var checkChat = false
    private var latestCount: String? = null
    private var stoppedReceipt: String? = null
    private var readCount = false
    private var cancelledPlan: String? = null

    @Volatile
    private var savingPlan: String? = null

    /** Moves each time there may be something to do. */
    private val news = MutableStateFlow(0)

    /** Between two tries to send. */
    private val trying = Rest()
    private var hold: Hold? = null

    /** Between two questions about what was sent. */
    private val asking = Rest()
    private var isChecking = false

    /** The server turned down the last question about a lost answer. Asked again, it may have come back. */
    private var hasNoAccess = false

    /** One question at a time about a lost answer, so none is settled by what was so before it was sent. */
    private val settling = Mutex()

    /** A request without an answer can still be on its way. Until this is over, the server not having it proves nothing. */
    private var underWay: Job? = null

    /** The same for what takes messages out of the session. It would also stop what is sent before it arrives. */
    private var takingOut: Job? = null

    /** The live connection had its moment to say whether the agent is at work. */
    private var hasListened = false
    private var preparing: Preparing? = null
    private var isStarting = false
    private var isPhoneFull = false
    private var deleted: Deleted? = null

    /** The person is closing the session. */
    private var isHeld = false
    private var discarded = false
    private var discardedDraft: Draft? = null

    /** What wasn't in the queue, or on its way, when that was cleared. It doesn't wait here again. */
    private var cleared = emptySet<String>()

    /** How often the person wanted to change something. */
    private var edits = 0

    /** What is being taken back from the server, so its end there isn't someone's Stop. */
    private var takenBack: String? = null

    /** The workspace isn't in the lists, and the server says that it is archived. */
    private var isArchived = false
    private var stop = StopState.Idle
    private var failedStop: PendingStop? = null

    /** Keep a known turn across a failed read, but let a new tap use history that arrived since. */
    private var unreadStop: StopChoice? = null

    private class StopChoice(
        val turnId: String?,
        val mine: PromptReceipt?,
        val joined: Set<String>,
        val leaving: String?,
    )

    private fun choice(
        turnId: String?,
        confirmed: Set<String>,
    ): StopChoice {
        val mine = queue.delivered.firstOrNull { !it.joinsTurn }?.receipt
        val joined = queue.messages.filter { it.joinsTurn && !it.isHere }.mapTo(mutableSetOf()) { it.id }
        val leaving = queue.messages.firstOrNull { it.state == State.Sending || it.state == State.Unsure }
        // Send now can itself open a turn when the workspace wakes.
        val opener = turnId ?: mine?.userMessageId ?: queue.delivered.firstOrNull()?.id ?: leaving?.id
        return StopChoice(opener, mine, joined + confirmed, leaving?.id)
    }

    /** How often someone stopped or closed the session while the app was open. */
    private var stops = 0
    private var stopNotice: StopNotice? = null

    /** The live connection can still show the turn that was stopped here. */
    private var isStopKnown = false
    private var inChat = emptySet<String>()
    private var ends = emptyList<PromptStatus>()
    private var latestSequence: Long? = null
    private var latestId: String? = null

    private fun remember(receipt: PromptReceipt) {
        if (receipt.sequence > (latestSequence ?: 0)) {
            latestSequence = receipt.sequence
            latestId = receipt.userMessageId
        }
    }

    /** Capture what was visible now. An offline edit can match receipts to these IDs after a restart. */
    public fun editingHistory(transcript: Transcript): CutHistory? {
        val revision = transcript.historyState?.revision ?: return null
        val last = transcript.messages.lastOrNull()?.id ?: return null
        val sequence = latestSequence
        val visible =
            if (sequence == null) {
                scope.launch { refreshReceipts() }
                buildSet {
                    transcript.opening?.let { add(it.id) }
                    for (row in transcript.messages) if (row.kind == "text") add(row.id)
                }
            } else {
                emptySet()
            }
        return CutHistory(revision, last, transcript.userRevision ?: 0, sequence, visible)
    }

    /** The first receipt read may have finished while the person typed. Never adopt an unseen send. */
    public fun preparedEdit(draft: Draft): Draft {
        val history = draft.expectedHistory ?: return draft
        val sequence = latestSequence ?: return draft
        if (history.sequence != null || (sequence != 0L && latestId !in history.visible)) return draft
        return draft.copy(expectedHistory = history.copy(sequence = sequence, visible = emptySet()))
    }

    private suspend fun refreshReceipts() {
        try {
            statuses(latestSequence ?: 0) { false }
        } catch (_: CloudFailure) {
            // An offline edit waits for the receipts before it can replace anything.
        }
    }

    /** The workspace as it was when something was sent that wakes it, so it says nothing about that yet. */
    private var workspaceBefore: Workspace? = null

    /** A message whose files are on their way. */
    private class Preparing(
        val id: String,
        val job: Job,
    )

    private class Deleted(
        val message: QueuedMessage,
        /** What stood before it. */
        val before: Set<String>,
    )

    /** A while in which nothing is tried again. It gets longer each time. */
    private inner class Rest {
        private var job: Job? = null
        private var next = FIRST_WAIT
        val isOn: Boolean get() = job != null

        fun begin(least: Duration = Duration.ZERO) {
            job?.cancel()
            val wait = minOf(maxOf(least, next), LONGEST_HOLD)
            next = minOf(next * 2, LONGEST_WAIT)
            job =
                scope.launch {
                    delay(wait)
                    job = null
                    look()
                }
        }

        fun end() {
            job?.cancel()
            job = null
            next = FIRST_WAIT
        }
    }

    init {
        scope.launch { read() }
        scope.launch {
            combine(foreground, state.map { it.planned?.notBefore }.distinctUntilChanged(), ::Pair)
                .collectLatest { (screen, at) ->
                    if (screen != null && at != null) {
                        delay(at - clock.millis())
                        look()
                    }
                }
        }
        scope.launch { signs.live.collect(::heard) }
        scope.launch {
            signs.isOnline.collect {
                if (it) {
                    release()
                } else {
                    checkChat = true
                    preparing?.job?.cancel()
                }
                look()
            }
        }
        scope.launch {
            signs.workspace.collect { workspace ->
                isArchived = false
                if (workspace?.archivedAt != null) pause()
                look()
            }
        }
    }

    internal val foreground get() = signs.foreground

    private val canPlan: Boolean
        get() =
            sends && latestCount != null && !isHeld && !sessionDeleted && !isBusy &&
                !queue.isPaused && queue.stop == null && queue.messages.all { it.isPlanned } &&
                signs.workspace.value?.let { it.canRun && it.state.known == WorkspaceState.Running } == true

    /** Keep the chosen request with the turn. It never joins the ordinary offline queue. */
    internal suspend fun plan(
        limit: Trouble.UsageLimit,
        content: MessageContent,
        options: SendOptions,
    ): Boolean =
        here {
            val at = limit.until?.toEpochMilli() ?: return@here false
            if (!canPlan || at <= clock.millis() || queue.planned != null || content.waitsForFiles) return@here false
            val message =
                QueuedMessage(
                    id = continuationId(chat.chatId, limit.turnId),
                    content = content,
                    options = options,
                    createdAt = at,
                    isRetry = true,
                    notBefore = at,
                    continueTurn = limit.turnId,
                    stopCount = latestCount,
                    lastStop = signs.workspace.value?.personStoppedAt ?: "none",
                )
            if (savingPlan != null) return@here false
            cancelledPlan = null
            savingPlan = message.id
            try {
                change { if (canPlan && it.planned == null) it.copy(messages = listOf(message)) else it } &&
                    queue.planned == message
            } finally {
                savingPlan = null
            }
        } ?: false

    public fun cancelPlan() {
        // The person can start typing while either the plan or its admission is being saved.
        val id = state.value.planned?.id ?: savingPlan ?: return
        scope.launch {
            cancelledPlan = id
            val saved = change { if (it.planned?.id == id) it.unplanned() else it }
            if (!saved && cancelledPlan == id) cancelledPlan = null
        }
    }

    // What the person does

    /** Did this saved job reach the server? A deletion is provisional until Undo goes away. */
    internal suspend fun delivered(id: String): Boolean =
        withContext(scope.coroutineContext.minusKey(Job)) {
            state.first {
                val message = queue[id]
                val refused = message?.state == State.NotSent && message.problem == SendProblem.SessionDeleted
                it.isReady && it.deleted != id && (message == null || message.state == State.Delivered || refused)
            }
            queue[id]?.state == State.Delivered || id in inChat
        }

    internal suspend fun localRetry(id: String): LocalRetry? = here { queue.localRetry?.takeIf { it.id == id } }

    /** Saves a message, and returns as soon as that is done. It goes when it is its turn. */
    public suspend fun send(
        content: MessageContent,
        options: SendOptions,
        place: SendPlace = SendPlace.Last,
        planReview: PlanReview? = null,
        id: String? = null,
        /** The message of the session that the person said differently. The session goes on from there. */
        replaces: String? = null,
        unavailable: Boolean = false,
        submitted: SubmittedDraft? = null,
        isRetry: Boolean = false,
        afterCompact: String? = null,
        reopen: Boolean = false,
    ): SendResult =
        here {
            val seen = if (latestCount == null) signs.lastSeen() else null
            val messageId = id ?: afterCompact?.let { continuationId(chat.chatId, it) } ?: newId()
            val message =
                QueuedMessage(
                    id = messageId,
                    continueTurn = afterCompact,
                    reopen = reopen,
                    content =
                        content.copy(
                            handoff =
                                content.handoff ?: queue.localRetry?.takeIf { it.id == replaces }?.handoff,
                        ),
                    options = options,
                    createdAt = clock.millis(),
                    planReview = planReview,
                    replaces = replaces,
                    isRetry = isRetry,
                    stopCount = latestCount,
                    lastStop =
                        signs.workspace.value?.personStoppedAt
                            ?: "none".takeIf { latestCount != null || signs.stillOpen != null },
                    refreshWake = signs.stillOpen != null && !readCount,
                    observedThrough = latestSequence.takeIf { latestCount == null },
                    observedTurn = seen?.id,
                    observedStopped = seen?.isStopped == true,
                    hasWoken = queue.messages.any { it.hasWoken },
                )
            val tooLarge = message.isTooLarge
            when {
                content.isEmpty -> return@here SendResult.Empty
                tooLarge && submitted == null -> return@here SendResult.TooLarge
                queue[messageId] != null -> return@here SendResult.Saved(messageId)
                queue.isFull && place == SendPlace.Last -> return@here SendResult.TooMany
            }
            stopNotice = null
            if (stop == StopState.Failed) stop = StopState.Idle
            val saved =
                change(submitted = submitted) {
                    val stopped = submitted?.stopNumber?.let { number -> number != stops } == true
                    val placed = it.with(message, place, stopped)
                    val next =
                        if (it.isPaused && !placed.isPaused) {
                            // Online delivery refreshes the count after a local Stop.
                            placed.atResume(if (signs.isOnline.value) null else latestCount ?: it.pausedCount)
                        } else {
                            placed
                        }
                    if (tooLarge) {
                        next.notSent(checkNotNull(next[messageId]), Posted.Refused(SendProblem.TooLarge))
                    } else if (unavailable) {
                        next.notSent(
                            checkNotNull(next[messageId]),
                            Posted.Refused(SendProblem.AgentNotSetUp, options.agent),
                        )
                    } else {
                        next
                    }
                }
            if (saved) SendResult.Saved(messageId) else SendResult.NotSaved
        } ?: SendResult.NotSaved

    /** Sends one before all others, and into the turn that runs. */
    public suspend fun sendNow(id: String) {
        here {
            change { it.sentNow(id, isTurn = !isStopping && (isBusy || it.delivered.any())) }
            // It goes before that one.
            preparing?.job?.cancel()
        }
    }

    /**
     * What the message says, to be changed. Until [saveEdit] or [leaveEdit], neither it nor what comes after it goes.
     * Null if it can't be changed any more.
     */
    public suspend fun edit(id: String): QueuedMessage? =
        here {
            val tap = ++edits
            val own = if (queue[id]?.state == State.Delivered) takeBack(id) else id
            // Meanwhile the person chose another one.
            if (tap != edits) return@here null
            change(mustSave = false) { if (own != null && it[own]?.isHere == true) it.copy(editing = own) else it }
            if (own == null || queue.editing != own) return@here null
            stopPreparing(own)
            queue[own]?.let { item ->
                item.copy(content = item.content.copy(handoff = item.content.handoff ?: queue.handoff))
            }
        }

    /** Keeps its place. [ofId] is the message the words are for, so they never replace those of another one. */
    public suspend fun saveEdit(
        content: MessageContent,
        options: SendOptions,
        ofId: String? = null,
        submitted: SubmittedDraft? = null,
    ): SendResult =
        here {
            val id = queue.editing?.takeIf { ofId == null || it == ofId } ?: return@here SendResult.NotSaved
            val message = queue[id] ?: return@here SendResult.NotSaved
            if (content.isEmpty) return@here SendResult.Empty
            if (message.copy(content = content, options = options).isTooLarge) return@here SendResult.TooLarge
            val updated =
                content.copy(
                    handoff = message.content.handoff,
                    expectedRevision = content.expectedRevision ?: message.content.expectedRevision,
                )
            val isSaved = change(submitted = submitted) { it.edited(id, updated, options) }
            if (isSaved && queue[id] != null) SendResult.Saved(id) else SendResult.NotSaved
        } ?: SendResult.NotSaved

    /** With [ofId] only if that is the message being changed: the person can have gone on to another one. */
    public suspend fun leaveEdit(ofId: String? = null) {
        here { change(mustSave = false) { if (ofId == null || it.editing == ofId) it.copy(editing = null) else it } }
    }

    internal fun deleted() {
        if (sessionDeleted) return
        sessionDeleted = true
        scope.launch {
            isRead.first { it }
            preparing?.job?.cancel()
            change(mustSave = false) { it }
        }
    }

    private fun SendQueue.checkedForDeletion(): SendQueue {
        if (messages.any { it.problem == SendProblem.SessionDeleted }) sessionDeleted = true
        return if (sessionDeleted) unplanned().afterDeletion() else this
    }

    /** A refusal can race a move or a retry. Only the original, definitely unsent row may leave. */
    public suspend fun recover(
        message: QueuedMessage,
        move: DraftMove,
    ): Boolean =
        here {
            val moved = NewDraft(move.destination.chatId, { move.onStored(move) }) { move.text }
            change(isLast = false, moved = moved, submitted = SubmittedDraft(move.restText)) { now ->
                if (!sessionDeleted || !message.isHere || now[message.id] != message) return@change now
                val rest = now.without(message.id)
                rest.copy(isPaused = rest.isPaused && rest.waiting.isNotEmpty())
            }
        } ?: false

    /** The new field takes ownership of the files, so this removal has no undo or cleanup. */
    public suspend fun moveEdit(
        id: String,
        move: DraftMove,
    ): Boolean =
        here {
            val moved = NewDraft(move.destination.chatId, { move.onStored(move) }) { move.text }
            change(isLast = false, moved = moved, submitted = SubmittedDraft(move.restText)) { now ->
                if (now.editing != id || now[id]?.isHere != true) return@change now
                val rest = now.without(id)
                // A sibling still waiting in this queue gets the history instead of the moved prompt.
                move.keepHistoryOnSource = rest.messages.isNotEmpty() || rest.unreadable.isNotEmpty()
                if (move.keepHistoryOnSource) rest else rest.copy(handoff = null)
            }
        } ?: false

    /** False if it can't be deleted any more, or that couldn't be saved. */
    public suspend fun delete(id: String): Boolean =
        here {
            val own = (if (queue[id]?.state == State.Delivered) takeBack(id) else id) ?: return@here false
            var last: Deleted? = null
            val isSaved =
                change(isLast = false) { now ->
                    // It can have left while something else was being saved.
                    last =
                        now[own]?.takeIf { it.isHere }?.let { message ->
                            Deleted(message, now.messages.takeWhile { it != message }.mapTo(HashSet()) { it.id })
                        }
                    if (last == null) now else now.without(own)
                }
            if (!isSaved || last == null) return@here false
            stopPreparing(own)
            deleted?.let { onGone(it.message) }
            deleted = last
            look()
            true
        } ?: false

    /** Brings back what was deleted last. */
    public suspend fun undoDelete() {
        here {
            val last = deleted ?: return@here
            if (change { it.with(last.message, last.before) } && deleted === last) deleted = null
            publish()
        }
    }

    /** It can't come back any more. */
    public suspend fun forgetDeleted() {
        here {
            deleted?.let { onGone(it.message) }
            deleted = null
            publish()
        }
    }

    /** Puts a waiting message before [other], or at the end. */
    public suspend fun move(
        id: String,
        other: String?,
    ) {
        here {
            change { it.moved(id, other) }
            preparing?.takeIf { queue.next(isBusy)?.id != it.id }?.job?.cancel()
        }
    }

    /** What waited after a Stop, or in a closed session, goes on. */
    public suspend fun resume() {
        here {
            // A busy agent may delay delivery. Save the comparison at Resume.
            val before = stops
            val known = latestCount ?: queue.pausedCount
            val guarded = signs.stillOpen != null || known != null || queue.messages.any { it.stopCount != null }
            val comparison =
                if (queue.isPaused && guarded && signs.isOnline.value) {
                    try {
                        count()
                    } catch (_: CloudFailure) {
                        known
                    }
                } else {
                    known
                }
            change {
                if (stops != before) it else it.resumed().atResume(comparison)
            }
        }
    }

    private fun SendQueue.atResume(count: String?): SendQueue {
        val acknowledged = if (count == null) stoppedReceipt ?: signs.lastSeen()?.takeIf { it.isStopped }?.id else null
        if (count == null && acknowledged == null) return this
        return checked(count, signs.workspace.value?.personStoppedAt ?: "none", acknowledged)
    }

    /**
     * The person closed the session, so what waits in it needs them, as after a Stop. Unlike [hold] this is saved.
     * False if [resume] shouldn't follow when they think better of it: it was so already, or nothing would have gone.
     */
    public suspend fun pause(): Boolean =
        here {
            var isNew = false
            stops++
            preparing?.job?.cancel()
            change(mustSave = false) {
                // What the server has can come back after a Stop, and would go again.
                isNew = !it.isPaused && (it.waiting.any() || it.goesOn == true)
                it.shut()
            }
            isNew
        } ?: false

    /** After Delete and close, only this running app can restore the waiting messages with Undo. */
    public suspend fun hold(
        isHeld: Boolean,
        delete: Boolean = false,
        drafts: Drafts? = null,
    ): Boolean =
        here {
            if (isHeld) {
                this.isHeld = true
                preparing?.job?.cancel()
            }
            if (delete || discarded) {
                if (!discard(isHeld, drafts)) {
                    if (isHeld) this.isHeld = false
                    look()
                    return@here false
                }
            }
            this.isHeld = isHeld
            if (!isHeld) cleared = emptySet()
            look()
            true
        } ?: false

    private suspend fun discard(
        deleting: Boolean,
        drafts: Drafts?,
    ): Boolean {
        if (drafts == null) return change(discard = deleting) { it }
        val rest = if (deleting) Draft() else discardedDraft ?: Draft()
        val previous =
            drafts.exchange(chat, rest) { text ->
                here { change(submitted = SubmittedDraft(text), discard = deleting) { it } } == true
            } ?: return false
        discardedDraft = previous.takeIf { deleting }
        return true
    }

    /** Deletes for good what waits here, because its session is closed. What is written after that goes as always. */
    public suspend fun clear(): Cleared =
        here {
            val wasHeld = isHeld
            isHeld = true
            preparing?.job?.cancel()
            // The answer to what is on its way says whether the server has it.
            withTimeoutOrNull(SETTLING) { news.first { queue.messages.none { it.state == State.Sending } } }
            val before = cleared
            val isSaved =
                change(discard = false) {
                    val others = it.messages.filterNot(QueuedMessage::isHere) + listOfNotNull(deleted?.message)
                    cleared = before + others.map(QueuedMessage::id)
                    it.cleared()
                }
            if (!isSaved) cleared = before
            isHeld = wasHeld && !isSaved
            if (isSaved) {
                discardedDraft = null
                deleted?.let { onGone(it.message) }
                deleted = null
            }
            look()
            when {
                !isSaved -> Cleared.NotSaved
                queue.messages.any() -> Cleared.NotAll
                else -> Cleared.All
            }
        } ?: Cleared.All

    /** Tries one again that didn't go. A workspace that didn't start is started first. */
    public suspend fun retry(id: String) {
        here {
            val message = queue[id] ?: return@here
            if (archived) return@here
            val stopsBefore = stops
            val needsStart = message.state == State.Delivered || message.problem == SendProblem.WorkspaceDidNotStart
            if (needsStart) {
                val workspace = availableWorkspace(message) ?: return@here
                if (!workspace.canRun || queue[id] != message || stopsBefore != stops) return@here
                val fresh =
                    try {
                        if (message.stopCount != null || signs.stillOpen != null) count() else null
                    } catch (_: CloudFailure) {
                        return@here
                    }
                if (queue[id] != message || stopsBefore != stops) return@here
                val failed = start(signs.workspace.value, fresh)
                if (failed != null) {
                    if (failed.code == "workspace_stopped") {
                        change(mustSave = false) { it.retried(id, false).held() }
                    }
                    return@here
                }
                change { it.checkedAfterStart(id, fresh, workspace.personStoppedAt) }
            }
            release()
            // A Stop after the tap counts more.
            change { it.retried(id, isAlone = it.isPaused && stops == stopsBefore) }
        }
    }

    /** Asks whether a message arrived whose answer was lost. */
    public suspend fun check() {
        here { settle(isAsked = true) }
    }

    /** Ends the turn that runs. What waits stays, until the person lets it go on. [turnId] is what the session calls it. */
    public suspend fun stop(
        turnId: String? = null,
        joined: Set<String> = emptySet(),
    ) {
        here {
            if (!sends) return@here
            stops++
            if (stop == StopState.Stopping) {
                change(mustSave = false) { it.held() }
                return@here
            }
            val retry = queue.stop ?: failedStop.takeIf { stop == StopState.Failed }
            val choice = unreadStop?.takeIf { stop == StopState.Failed } ?: choice(turnId, joined)
            unreadStop = null
            stop = StopState.Stopping
            stopNotice = null
            failedStop = null
            preparing?.job?.cancel()
            publish()
            change(mustSave = false) { it.held() }
            if (retry != null) {
                if (queue.stop == null) change(mustSave = false) { it.stopping(retry) }
                return@here settleStop(isAsked = true, repeat = true)
            }
            withTimeoutOrNull(SETTLING) { news.first { queue.messages.none { it.state == State.Sending } } }
            if (signs.live.value != null && !isBusy && queue.messages.all { it.isHere }) {
                return@here finishStop(StopNotice.AlreadyFinished)
            }
            val from = choice.mine?.sequence ?: 1L.takeIf { choice.joined.isNotEmpty() }
            val snapshot = readStop(from)
            if (snapshot == null || choice.turnId == null) {
                unreadStop = choice.takeIf { it.turnId != null }
                return@here failStop(null)
            }
            val receipt = snapshot.target(choice.turnId, choice.mine, choice.joined)
            if (snapshot.items.any { it.receipt == receipt && it.state.known?.isOver == true && it.cancelRequested }) {
                return@here finishStop(StopNotice.AlreadyFinished)
            }
            val pending =
                PendingStop(
                    epoch = receipt?.epoch ?: snapshot.epoch,
                    turnId = choice.turnId,
                    sequence = receipt?.sequence,
                    messageId = receipt?.userMessageId,
                )
            if (receipt == null) {
                if (snapshot.current != null) return@here finishStop(StopNotice.NewerTurn)
                if (choice.leaving == null || queue[choice.leaving]?.isHere == true) {
                    return@here finishStop(StopNotice.AlreadyFinished)
                }
            }
            change(mustSave = false) { it.stopping(pending) }
            if (receipt == null) {
                // A message still in flight has no receipt. Cancel it by its own receipt once it arrives.
                if (client.targetsStop) {
                    change(mustSave = false) { it.stopped(beforeArrival = true) }
                    return@here stopEnded(StopState.Idle)
                }
                return@here sendStop(pending, targeted = false)
            }
            resolveStop(pending, snapshot, repeat = true)
        }
    }

    /** Asks whether a Stop arrived whose answer was lost. It never stops again by itself. */
    public suspend fun checkStop() {
        here { if (stop != StopState.Stopping) settleStop(isAsked = true) }
    }

    /** The session is on screen and shows these messages. */
    internal fun shows(messageIds: Set<String>) {
        if (messageIds == inChat) return
        inChat = messageIds
        scope.launch {
            isRead.first { it }
            change(mustSave = false) { it.inChat(messageIds) }
            publish()
        }
    }

    /** The access to its workspace ended. */
    internal fun end() {
        hasEnded = true
        preparing?.job?.cancel()
        queue = SendQueue()
        mutableSentIds.value = emptySet()
        mutableState.value = SendState()
    }

    /** After [end], returns when nothing is written any more. */
    internal suspend fun lastSaved(): Unit = saves.withLock {}

    /** Returns when [state] has what an earlier start of the app left. */
    internal suspend fun restored() {
        isRead.first { it }
    }

    /** Snapshot while the chat is open, so a later offline Send has a comparison. */
    internal suspend fun readWake(asleep: Boolean = false) {
        here {
            if (signs.isOnline.value) {
                // Sleep advances the count. A new tap during this read must ask again before delivery.
                if (asleep) {
                    latestCount = null
                    readCount = false
                }
                try {
                    count()
                    publish()
                } catch (_: CloudFailure) {
                    // A missing comparison is read before delivery.
                }
            }
        }
    }

    private suspend fun count(): String? {
        val result = client.prompts(chat, 0, limit = 1, readWake = true)
        if (result.nextAfter == null) {
            val last = result.items.lastOrNull()
            if (last != null) {
                remember(last.receipt)
            } else if (latestSequence == null) {
                latestSequence = 0
            }
        }
        latestCount = result.stopCount
        readCount = true
        return result.stopCount
    }

    /** Asks how the last messages of the session ended, for what the session itself doesn't say. */
    internal suspend fun readEnds() {
        here { observe() }
    }

    // The queue

    private suspend fun <T> here(work: suspend () -> T): T? =
        scope
            .async {
                isRead.first { it }
                if (hasEnded) null else work()
            }.await()

    private suspend fun read() {
        var wait = FIRST_WAIT
        while (true) {
            try {
                val record = saved.sendQueue(account, chat)
                kept = record?.queue() ?: SendQueue()
                queue = kept.restored(record?.editedId, chat.chatId).checkedForDeletion()
                break
            } catch (_: IOException) {
                // A damaged queue must not keep the person from reading the chat.
                mutableSentIds.value = emptySet()
                delay(wait)
                wait = minOf(wait * 2, LONGEST_WAIT)
            }
        }
        if (queue.waiting.isNotEmpty()) checkChat = true
        if (queue.stop != null) stop = if (queue.stop?.accepted == true) StopState.Stopping else StopState.Unsure
        if (queue.stop != null || queue.unsure != null) lost()
        if (queue.messages.any { it.mustReplace }) takingOut = settling()
        for (message in queue.delivered) message.receipt?.let(::remember)
        if (queue.delivered.any()) workspaceBefore = signs.workspace.value
        isRead.value = true
        publish()
        if (sends) work()
    }

    /**
     * Saves the change before it counts. With [mustSave] false it counts anyway: then the server has told something, and
     * what is on the disk leads to asking the same again.
     */
    private suspend fun change(
        mustSave: Boolean = true,
        /** What leaves the queue doesn't come back. */
        isLast: Boolean = true,
        submitted: SubmittedDraft? = null,
        moved: NewDraft? = null,
        discard: Boolean? = null,
        change: (SendQueue) -> SendQueue,
    ): Boolean =
        saves.withLock {
            val changed = change(queue)
            val transfer = !isLast && submitted != null
            if (hasEnded || (transfer && (changed == queue || discarded))) return@withLock false
            val remaining = changed.without(cleared).checkedForDeletion()
            // A send can return to the queue while its workspace is archived.
            val ready = if (archived && remaining.waiting.isNotEmpty()) remaining.shut() else remaining
            val next =
                when {
                    ready.isPaused == queue.isPaused -> ready
                    ready.isPaused -> ready.copy(pausedCount = latestCount)
                    else -> ready.copy(pausedCount = null)
                }
            val deleting = discard ?: discarded
            val durable = if (deleting) next.cleared() else next
            val isSaved =
                (durable == kept && submitted == null && moved == null) ||
                    saved.save(account, chat, durable.changeFrom(kept, moved, submitted))
            if (isSaved) {
                kept = durable
                discarded = deleting
            }
            isPhoneFull = !isSaved
            val isNew = next != queue && (isSaved || !mustSave)
            val before = queue.messages
            if (isNew) queue = next
            if (isLast) (before - queue.messages.toSet()).filterNot(::isStillHere).forEach(onGone)
            // Delete publishes once its Undo entry is installed.
            if (!isNew) {
                publish()
            } else if (isLast || moved != null) {
                look()
            }
            isSaved
        }

    /** Also under another name, because the server had it once. */
    private fun isStillHere(message: QueuedMessage) =
        queue.messages.any { it.id == message.id || it.content == message.content }

    private fun look() {
        news.value += 1
        publish()
    }

    private fun publish() {
        if (!isRead.value || hasEnded) return
        val waits = queue.delivered.filter { !it.hasBegun }
        val workspace = signs.workspace.value
        val state = workspace?.state?.known
        // Keep the notice through the next attempt, until its answer is known.
        val updating =
            hold == Hold.Update && !archived &&
                queue.messages.any { it.state == State.Waiting || it.state == State.Sending }
        val facts =
            SendFacts(
                live = signs.live.value,
                isArchived = archived,
                isAwake = if (archived) false else state?.let { it == WorkspaceState.Running },
                hasNotStarted = !isStarting && waits.any { hasNotStarted(it) },
                hold = hold.takeIf { trying.isOn || updating },
                isOnline = signs.isOnline.value,
                isChecking = isChecking,
                hasNoAccess = hasNoAccess,
                isStopping = isStopping,
                inChat = inChat,
            )
        val (rows, outgoing) = queue.places(facts)
        mutableSentIds.value = queue.sentIds
        mutableState.value =
            SendState(
                isReady = true,
                canPlan = canPlan || queue.planned != null,
                planned = queue.planned,
                pendingChoice = queue.handoff?.choice,
                rows = rows,
                outgoing = outgoing,
                sentNames =
                    queue.sentNames +
                        queue.messages.filterNot { it.isHere }.mapNotNull { message ->
                            message.content.sentNames?.let { message.id to it }
                        },
                isPaused = queue.isPaused,
                isFull = queue.isFull,
                isUpdating = updating,
                isPhoneFull = isPhoneFull,
                editing = queue.editing,
                deleted = deleted?.message?.id,
                stop = stop,
                stopNotice = stopNotice,
                stopNumber = stops,
                canStop = sends && isBusy,
                stoppedTurns = queue.stoppedTurns.toSet(),
                ends = ends,
                hasUnreadable = queue.unreadable.any(),
                sentSpeeds = queue.sentSpeeds,
                acceptedAt = queue.acceptedAt,
                waitingSpeed =
                    queue.messages
                        .lastOrNull {
                            it.state != State.Delivered && it.state != State.NotSent && it.planReview == null &&
                                it.id != queue.editing && it.options.speed != null
                        }?.options
                        ?.speed,
                lastAcceptedSpeed = queue.lastAcceptedSpeed,
            )
    }

    /** A message that was sent wakes its workspace. If that is asleep or broken after all, only a new start helps. */
    private fun hasNotStarted(message: QueuedMessage): Boolean {
        val workspace = signs.workspace.value ?: return false
        return workspace.isAtRest && (workspace !== workspaceBefore || age(message) >= PATIENCE)
    }

    private val Workspace.isAtRest: Boolean
        get() = state.known == WorkspaceState.Failed || state.known == WorkspaceState.Stopped

    private fun age(message: QueuedMessage): Duration =
        (clock.millis() - (message.deliveredAt ?: message.createdAt)).milliseconds

    // Sending

    private suspend fun work(): Nothing {
        while (true) {
            val before = news.value
            step()
            news.first { it != before }
        }
    }

    /** Does the one thing that is next. There is news when that is done, and when there may be something else. */
    private suspend fun step() {
        if (hasEnded || !signs.isOnline.value || trying.isOn) return
        if (stop == StopState.Stopping && queue.stop?.accepted != true) return
        val next = queue.next(isBusy).takeUnless { isHeld }
        val slipped = queue.slipped
        when {
            queue.stop != null -> if (!asking.isOn) settleStop()
            queue.unsure != null -> if (!asking.isOn) settle()
            slipped != null -> if (!asking.isOn) stopLate(slipped)
            next != null -> go(next)
            queue.planned != null && !isHeld -> continueIfDue(checkNotNull(queue.planned))
            queue.delivered.any() && !isBusy -> if (!asking.isOn) observe()
        }
    }

    private suspend fun continueIfDue(message: QueuedMessage) {
        val screen = foreground.value ?: return
        val at = message.notBefore ?: return
        if (clock.millis() < at) return
        try {
            val workspace = client.workspace(chat.workspace.organizationId, chat.workspace.workspaceId)
            val eligible =
                workspace.canRun && workspace.archivedAt == null &&
                    workspace.state.known == WorkspaceState.Running && !queue.isPaused && !isBusy &&
                    signs.stillOpen?.invoke() == true && message.stopCount != null && count() == message.stopCount
            val limit = if (eligible) signs.currentLimit(workspace) else null
            if (queue.planned !== message || screen !== foreground.value || isHeld || sessionDeleted) return
            if (limit?.turnId == message.continueTurn && limit?.until?.toEpochMilli() == at && !isBusy &&
                stillLast(message) && screen === foreground.value && !isBusy
            ) {
                post(message, screen)
                return
            }
        } catch (failure: CloudFailure) {
            if (failure.passes) return hold(failure.hold)
        }
        change(mustSave = false) { if (it.planned == message) it.unplanned() else it }
    }

    /** Prompt admission can be ahead of the transcript. A simultaneous automatic retry shares our ID. */
    private suspend fun stillLast(message: QueuedMessage): Boolean {
        val snapshot = client.stopSnapshot(chat, 0, readWake = true)
        if (snapshot.stopCount != message.stopCount) return false
        val last = snapshot.items.lastOrNull() ?: return true
        return last.receipt.userMessageId == message.continueTurn || last.receipt.userMessageId == message.id
    }

    /** Include the visible receipt itself. Its cancellation can be the first news of a Stop. */
    private suspend fun stoppedSince(message: QueuedMessage): Boolean {
        val after = ((message.observedThrough ?: 0) - 1).coerceAtLeast(0)
        val items = statuses(after) { false }
        val newest = items.lastOrNull() ?: return false
        val visible = items.find { it.receipt.userMessageId == message.observedTurn }
        val through = message.observedThrough ?: visible?.receipt?.sequence ?: newest.receipt.sequence
        val stopped =
            items.lastOrNull {
                (it.isStopOfSomeone || (it.cancelRequested && it.state.known?.isOver != true)) &&
                    (it.receipt.sequence > through || it === newest) &&
                    !(it === visible && message.observedStopped)
            } ?: return false
        stoppedReceipt = stopped.receipt.userMessageId
        return true
    }

    /** A lost guarded cut reply can account for exactly one chat epoch and no workspace Stop. */
    private suspend fun wasOurCut(
        message: QueuedMessage,
        count: String?,
    ): Boolean {
        val guard = message.frozenCut?.takeIf { message.mustReplace } ?: return false
        val sequence = guard.sequence ?: return false
        val before = message.stopCount ?: return false
        val history = client.messages(chat, 0 until 1).historyState ?: return false
        val epoch = history.beforeEpoch?.toLongOrNull() ?: return false
        if (history.revision != guard.revision + 1 || epoch <= 0) return false
        // prompt-wake-v1 combines the chat epoch with both workspace comparisons.
        val workspace = before.substringAfter('.', "")
        if (before != "${epoch - 1}.$workspace" || count != "$epoch.$workspace") return false
        val now = client.stopSnapshot(chat, sequence, readWake = true)
        return now.stopCount == count && now.items.isEmpty()
    }

    private suspend fun go(message: QueuedMessage) {
        val isKnown = signs.live.value != null && signs.workspace.value != null
        if (!isKnown && !message.joinsTurn && !hasListened) {
            hasListened = true
            withTimeoutOrNull(LISTENING) {
                signs.live.first { it != null }
                signs.workspace.first { it != null }
            }
            return look()
        }
        takingOut?.takeIf { it.isActive }?.let {
            it.join()
            return look()
        }
        if (message.hasWoken && isStarting && signs.workspace.value == null) return
        val needsCount =
            message.body == null && message.stopCount == null &&
                (message.refreshWake || (signs.stillOpen != null && (!readCount || latestCount != null)))
        val seen = signs.workspace.value
        val verify = (checkChat || needsCount) && signs.stillOpen != null
        val workspace = availableWorkspace(message, verify) ?: return
        if (sessionDeleted || isHeld || queue.next(isBusy) != message || !signs.isOnline.value) return
        if (!workspace.canRun) return fail(message, SendProblem.NoAccess)
        try {
            // That took a while, so something else can be next.
            val waited = checkChat
            if (message.reopen) {
                if (!waited && signs.open()) checkChat = true
                val saved = change { if (it.isUntouched(message)) it.opened(message.id) else it }
                if (!saved) return hold(Hold.Busy, SAVE_AGAIN)
                return look()
            }
            if (checkChat || (message.body == null && signs.stillOpen != null)) {
                val open = signs.stillOpen?.invoke() ?: true
                if (!signs.isOnline.value || queue.next(isBusy) != message || sessionDeleted || isHeld) return
                if (!open) {
                    pause()
                    return
                }
            }
            // A frozen retry may already have a receipt, which takes precedence over a later Stop.
            if (message.body == null && verify && message.lastStop != null &&
                message.lastStop != (workspace.personStoppedAt ?: "none")
            ) {
                pause()
                return
            }
            val checkReceipts =
                (waited || (needsCount && !message.hasReplaced)) && signs.stillOpen != null &&
                    message.body == null && message.stopCount == null
            if (checkReceipts) {
                val stopped = stoppedSince(message)
                if (queue.next(isBusy) != message || isHeld || sessionDeleted) return
                if (stopped) {
                    pause()
                    return
                }
            }
            // The workspace gets the bytes before prompt admission can reject a stale count.
            if (needsCount || (checkReceipts && latestCount != null) ||
                ((message.content.waitsForFiles || waited) && message.stopCount != null && message.body == null)
            ) {
                // Use the count from the same read that checked cancellation.
                val count = if (checkReceipts) latestCount else count()
                if (message != queue.next(isBusy) || isHeld || sessionDeleted || !signs.isOnline.value) return
                if (message.stopCount != null && count != message.stopCount && !wasOurCut(message, count)) {
                    pause()
                    return
                }
                val last = workspace.personStoppedAt ?: "none"
                val saved = change { if (it.next(isBusy) == message) it.checked(count, last) else it }
                if (!saved) return hold(Hold.Busy, SAVE_AGAIN)
                if (queue.next(isBusy) != message) return
            }
            if (signs.stillOpen == null && signs.open()) return look()
            checkChat = false
        } catch (failure: CloudFailure) {
            return if (failure.passes) hold(failure.hold) else fail(message, failure.problem)
        }
        if (sessionDeleted || archived || isHeld || queue.next(isBusy) != message) return
        // A room or prompt read can outlive the transition from stopped to starting.
        if (seen !== signs.workspace.value) return look()
        // A note that joins an accepted plan shares its wake, even before the list shows the start.
        val joining = message.joinsTurn && workspace === workspaceBefore && queue.delivered.isNotEmpty()
        if (!joining && message.body == null && message.hasWoken &&
            (workspace.state.known == WorkspaceState.Stopped || workspace.state.known == WorkspaceState.Stopping)
        ) {
            if (!isStarting) pause()
            return
        }
        if (message.content.waitsForFiles || message.mustReplace) prepare(message, workspace) else post(message)
    }

    private val archived: Boolean get() = isArchived || signs.workspace.value?.archivedAt != null

    private val Workspace.canRun: Boolean
        get() = (access(account.accountId) as? WorkspaceAccess.Available)?.canExecute == true

    /** Sending or starting would bring the workspace back from the archive. */
    private suspend fun availableWorkspace(
        message: QueuedMessage,
        verify: Boolean = false,
    ): Workspace? {
        if (archived) return null
        val workspace = signs.workspace.value?.takeUnless { verify } ?: askedWorkspace(message) ?: return null
        if (workspace.archivedAt == null) return workspace.takeUnless { archived }
        isArchived = signs.workspace.value == null
        pause()
        return null
    }

    /** One that isn't in the lists can be archived. */
    private suspend fun askedWorkspace(message: QueuedMessage): Workspace? =
        try {
            client.workspace(chat.workspace.organizationId, chat.workspace.workspaceId)
        } catch (failure: CloudFailure) {
            if (failure.reason ==
                CloudFailure.Reason.Refused
            ) {
                if (message.isHere) fail(message, SendProblem.NoAccess)
            } else {
                hold(failure.hold)
            }
            null
        }

    /** Unless the person did something else with it meanwhile. */
    private suspend fun fail(
        message: QueuedMessage,
        problem: SendProblem,
    ) {
        change(mustSave = false) {
            if (it.isUntouched(message)) it.notSent(message, Posted.Refused(problem)) else it
        }
    }

    private suspend fun QueuedMessage.encoded(): EncodedPrompt {
        body?.let { return EncodedPrompt(it) }
        val selected = content.copy(handoff = content.handoff ?: queue.handoff)
        if (selected.handoff == null) {
            if (isRetry) return request().encodedWithHandoff(selected, MOST_BYTES)
            return EncodedPrompt(request().encodedWithComments(selected, MOST_BYTES))
        }
        return withContext(Dispatchers.Default) { request().encodedWithHandoff(selected, MOST_BYTES) }
    }

    private suspend fun post(
        message: QueuedMessage,
        screen: Any? = null,
    ) {
        val stopsBefore = stops
        val encoded = message.encoded()
        val body = encoded.body
        if (encoded.missing || body.encodeToByteArray().size > MOST_BYTES) return fail(message, SendProblem.TooLarge)
        // Nothing leaves that isn't on the disk as leaving, or that isn't what is next any more.
        val isSaved =
            change {
                val next = if (message.isPlanned) it.planned else it.next(isBusy)
                val isNext = stop != StopState.Stopping && !isHeld && next == message
                if (!isNext) return@change it
                val sending = it.sending(message.id, body)
                val retry = encoded.localRetry ?: return@change sending
                sending.copy(localRetry = retry)
            }
        if (!isSaved) {
            trying.end()
            return hold(Hold.Busy, SAVE_AGAIN)
        }
        if (queue[message.id]?.state != State.Sending) return
        // The person tapped Stop or closed the session while that was saved, or someone put the workspace away.
        if (sessionDeleted || stops != stopsBefore || isHeld || archived || !signs.isOnline.value) {
            return notNow(message, stopsBefore)
        }
        if (message.isPlanned) {
            val due = screen === foreground.value && clock.millis() >= checkNotNull(message.notBefore)
            if (!due || isBusy || queue.isPaused || cancelledPlan == message.id) return notNow(message, stopsBefore)
        }
        val before = signs.workspace.value
        val posted = client.post(chat, message.id, body, message.stopCount, message.lastStop)
        if (posted !is Posted.NotNow) {
            hold = null
            trying.end()
        }
        when (posted) {
            is Posted.Accepted -> {
                workspaceBefore = before
                arrived(message.id, posted.receipt)
            }

            is Posted.NotNow -> {
                checkChat = true
                notNow(message, stopsBefore)
                hold(posted.hold, posted.retryAfter)
            }

            is Posted.Refused -> {
                change(mustSave = false) {
                    if (message.isPlanned) it.without(message.id) else it.notSent(message, posted)
                }
            }

            Posted.Taken -> {
                taken(message.id)
            }

            Posted.Stopped -> {
                // Admission returns an existing receipt before comparing the stop count.
                change(mustSave = false) { it.notNow(message.copy(body = null)).held() }
            }

            Posted.Lost -> {
                lost()
                isChecking = true
                change(mustSave = false) { it.unsure(message.id) }
                settle(isAsked = true)
            }
        }
    }

    private suspend fun notNow(
        message: QueuedMessage,
        stopsBefore: Int,
    ) {
        // After a Stop it doesn't go before the others any more.
        change(mustSave = false) {
            if (message.isPlanned &&
                (cancelledPlan == message.id || stops != stopsBefore || it.messages.size > 1 || it.isPaused)
            ) {
                it.without(message.id)
            } else {
                it.notNow(if (stops == stopsBefore) message else message.plain)
            }
        }
    }

    private fun lost() {
        underWay = settling()
    }

    private fun settling() = scope.launch { delay(SETTLING) }

    /** Another ID for a message that waits again. */
    private fun again(id: String): String = newId().also { if (id in cleared) cleared += it }

    private suspend fun taken(id: String) {
        val message = queue[id] ?: return
        if (message.continueTurn != null) {
            // Another device continued this turn first, possibly with different words or options.
            change(mustSave = false) { now ->
                val retry = now.localRetry?.takeUnless { it.id == id }
                now.without(id).copy(localRetry = retry)
            }
            signs.refreshChat()
            return
        }
        change(mustSave = false) { it.renamed(id, again(id), SendProblem.EarlierVersionArrived) }
    }

    private suspend fun arrived(
        id: String,
        receipt: PromptReceipt,
    ) {
        remember(receipt)
        asking.end()
        queue[id]?.takeIf { it.state != State.Delivered }?.let(onArrived)
        val isLate = queue[id]?.stoppedThrough?.let { receipt.epoch > it } == true
        if (!isLate) {
            // The live connection tells of its turn in a moment.
            asking.begin()
        }
        scope.launch {
            delay(PATIENCE)
            // The workspace may never have started.
            look()
        }
        change(mustSave = false) {
            val delivered = it.delivered(id, receipt, clock.millis())
            val woke =
                receipt.workspaceState.known == WorkspaceState.Stopped ||
                    receipt.workspaceState.known == WorkspaceState.Stopping
            val now = if (woke) delivered.withWake(true) else delivered
            // The next Stop is another one.
            if (isStopping || now[id]?.isStopped == true) now else now.copy(goesOn = null)
        }
    }

    private suspend fun prepare(
        message: QueuedMessage,
        workspace: Workspace,
    ) {
        when (workspace.state.known) {
            WorkspaceState.Running -> {}

            // Started again and again by itself, a broken one would never rest.
            WorkspaceState.Failed -> {
                return if (isStarting) Unit else fail(message, SendProblem.WorkspaceDidNotStart)
            }

            WorkspaceState.Stopped -> {
                return if (isStarting) Unit else wake(message)
            }

            else -> {
                return
            }
        }
        var isReady = false
        var failure: CloudFailure? = null
        val work =
            scope.launch {
                try {
                    if (message.content.waitsForFiles) prepareFiles(message) else replace(message)
                    isReady = true
                } catch (refused: CloudFailure) {
                    failure = refused
                }
            }
        preparing = Preparing(message.id, work)
        work.join()
        preparing = null
        if (isReady) {
            hold = null
            trying.end()
        }
        failure?.let { failure ->
            val isAboutFiles = message.content.waitsForFiles
            when {
                !failure.passes -> fail(message, if (isAboutFiles) SendProblem.FilesFailed else failure.problem)
                else -> hold(failure.hold)
            }
        }
        look()
    }

    private suspend fun prepareFiles(message: QueuedMessage) {
        val content = files.prepare(chat, message.content)
        checkChat = true
        change(mustSave = false) { if (it.isUntouched(message)) it.prepared(message.id, content) else it }
    }

    /** Older workers cannot check the turn and cut atomically. Stop only the turn the person saw. */
    private suspend fun canCut(
        message: QueuedMessage,
        expected: Long,
    ): Boolean {
        val snapshot = if (client.targetsStop) client.stopSnapshot(chat, 0, readWake = true) else null
        if (message.stopCount != null && snapshot?.stopCount != null && message.stopCount != snapshot.stopCount) {
            pause()
            return false
        }
        if (client.messages(chat, 0 until 1).revision != expected) {
            fail(message, SendProblem.HistoryChanged)
            return false
        }
        if (snapshot == null || (snapshot.current == null && !isBusy)) return true
        val before = signs.transcript()
        if (before?.revision != expected) return refuseCut(message)
        val turn = TurnRecord.latest(before) ?: return refuseCut(message)
        val target = snapshot.target(turn.id, null, turn.joined)
        if (target == null ||
            (snapshot.current != null && snapshot.current.receipt != target)
        ) {
            return refuseCut(message)
        }
        if (isStopping || isHeld || queue.next(isBusy) != message || sessionDeleted || archived) return false
        val answer =
            try {
                client.stop(chat, target.epoch, target.sequence, target.userMessageId)
            } catch (failure: CloudFailure) {
                if (!failure.rejectsStopFields) throw failure
                // Older servers only have the worker's stop during the cut.
                null
            }
        if (answer?.result == "newer_turn") return refuseCut(message)
        // A successor can have a receipt before it appears in history.
        if (client.stopSnapshot(chat, target.sequence).items.isNotEmpty()) return refuseCut(message)
        val after = signs.transcript() ?: return refuseCut(message)
        if (after.revision == expected) return true
        // Cancellation itself can change the transcript. Never let that excuse a later user message.
        val latest = TurnRecord.latest(after)
        if (answer?.result == "stopped" && latest?.id == turn.id && latest.joined == turn.joined &&
            latest.isStopped
        ) {
            return true
        }
        return refuseCut(message)
    }

    private suspend fun refuseCut(message: QueuedMessage): Boolean {
        stopNotice = StopNotice.NewerTurn
        fail(message, SendProblem.HistoryChanged)
        return false
    }

    /** Done twice, it takes out nothing more. */
    private suspend fun replace(message: QueuedMessage) {
        if (message.isTooLarge || message.encoded().missing) return fail(message, SendProblem.TooLarge)
        val open = queue.delivered.filter { !it.hasBegun }
        val begun = open.filter { isInChat(it) ?: throw CloudFailure(CloudFailure.Reason.Unreachable) }.map { it.id }
        // A queued edit keeps the transcript the person saw, even after a restart.
        val expected = message.content.expectedRevision ?: return fail(message, SendProblem.HistoryChanged)
        val history = message.content.asDraft.expectedHistory
        val before = client.messages(chat, 0 until 1).revision
        if (history == null && before != expected) return fail(message, SendProblem.HistoryChanged)
        if (!change { if (it.next(isBusy) == message) it.cut(begun) else it }) return hold(Hold.Busy, SAVE_AGAIN)
        // The person tapped Stop, closed the session or changed it meanwhile.
        if (stop == StopState.Stopping || isHeld || queue.next(isBusy) != message) return
        var pending = message
        val request =
            CutRequest(message.frozenCut) { tail ->
                if (history == null) throw CloudFailure(CloudFailure.Reason.Refused, code = "CHAT_HISTORY_CHANGED")
                val receipts = statuses(history.sequence ?: 0) { false }.map { it.receipt }
                val shown = inChat + queue.delivered.map { it.id }
                val guard = history.atSend(receipts, tail, queue.sentIds, shown)
                val frozen = message.copy(frozenCut = guard)
                if (!change { if (it.isUntouched(message)) it.freeze(frozen) else it }) {
                    hold(Hold.Busy, SAVE_AGAIN)
                    return@CutRequest null
                }
                pending = frozen
                guard
            }
        var started = false
        var isAnswered = false
        try {
            // Only the legacy path compares mirror revisions, which change on every streamed fragment.
            val removed =
                takeOut(checkNotNull(message.replaces), request) { guarded ->
                    // A second check means the worker refused the guarded cut without stopping anything.
                    if (started) {
                        started = false
                        isStopKnown = false
                    }
                    if (!guarded) {
                        if (before != expected) {
                            fail(pending, SendProblem.HistoryChanged)
                            return@takeOut false
                        }
                        if (!canCut(pending, expected)) return@takeOut false
                    }
                    if (sessionDeleted || archived || isStopping || isHeld || queue.next(isBusy) != pending) {
                        return@takeOut false
                    }
                    // What runs ends with it, and that isn't someone's Stop.
                    isStopKnown = true
                    started = true
                    true
                }
            if (!removed) return
            isAnswered = true
            // What was at work is over.
            asking.end()
            change(mustSave = false) { it.replaced(message.id) }
        } catch (failure: CloudFailure) {
            if (started) {
                isAnswered = failure.reason == CloudFailure.Reason.Refused
                isStopKnown = !isAnswered
            }
            if (failure.code == "CHAT_HISTORY_CHANGED") {
                if (started) refreshReceipts()
                return fail(pending, SendProblem.HistoryChanged)
            }
            if (!failure.passes) return fail(pending, failure.problem)
            throw failure
        } finally {
            if (started) {
                if (!isAnswered) takingOut = settling()
                forgetStop()
            }
        }
    }

    private fun stopPreparing(id: String) {
        preparing?.takeIf { it.id == id }?.job?.cancel()
    }

    private suspend fun wake(message: QueuedMessage) {
        // Android may end the process after the server started the machine but before the reply.
        val saved = change { if (it.next(isBusy) == message) it.withWake(true) else it }
        if (!saved) return hold(Hold.Busy, SAVE_AGAIN)
        val waking = message.copy(hasWoken = true)
        if (queue.next(isBusy) != waking || sessionDeleted || isHeld || archived) return
        // A failed start can arrive during the save. Only a tap on Retry may ask for recovery.
        val workspace = signs.workspace.value
        if (workspace?.state?.known == WorkspaceState.Failed) return look()
        val failure = start(workspace, message.stopCount) ?: return
        when {
            failure.code == "workspace_stopped" -> {
                pause()
            }

            failure.passes -> {
                hold(failure.hold)
                if (!failure.mayHaveArrived) change(mustSave = false) { it.withWake(false) }
            }

            failure.endsAccess -> {
                fail(waking, SendProblem.NoAccess)
            }

            else -> {
                fail(waking, SendProblem.WorkspaceDidNotStart)
            }
        }
    }

    private val CloudFailure.passes: Boolean
        get() =
            reason == CloudFailure.Reason.Unreachable || reason == CloudFailure.Reason.SignIn ||
                // It has just fallen asleep, and is woken again.
                code == LinkProtocol.NOT_RUNNING

    /** The workspace is gone, or this person may not use it any more. Trying again alone would only be refused again. */
    private val CloudFailure.endsAccess: Boolean get() = status == 403 || status == 404

    private val CloudFailure.problem: SendProblem
        get() = if (endsAccess) SendProblem.NoAccess else SendProblem.Refused

    private val CloudFailure.hold: Hold
        get() =
            when {
                reason == CloudFailure.Reason.SignIn -> Hold.SignIn
                isServerUpdate(code) -> Hold.Update
                status == null -> Hold.Connection
                else -> Hold.Busy
            }

    /** Nothing goes until this has passed. */
    private fun hold(
        hold: Hold,
        least: Duration? = null,
    ) {
        this.hold = hold
        trying.begin(least ?: Duration.ZERO)
        publish()
    }

    private fun release() {
        hold = null
        trying.end()
        asking.end()
        hasListened = false
        isArchived = false
        look()
    }

    /** Settles what happened to a message whose answer was lost. */
    private suspend fun settle(isAsked: Boolean = false) {
        // Asked again and again by itself, it doesn't show.
        isChecking = isAsked || underWay?.isActive == true
        publish()
        settling.withLock {
            underWay?.join()
            queue.unsure?.let { settle(it) }
        }
        isChecking = false
        publish()
    }

    private suspend fun settle(message: QueuedMessage) {
        val receipt =
            try {
                statuses(message.after) { items -> items.any { it.receipt.userMessageId == message.id } }
                    .find { it.receipt.userMessageId == message.id }
                    ?.receipt
            } catch (failure: CloudFailure) {
                hasNoAccess = failure.endsAccess
                return asking.begin()
            }
        hasNoAccess = false
        asking.end()
        when {
            receipt == null -> {
                change(mustSave = false) { it.notSent(message, Posted.Refused(SendProblem.NotReceived)) }
            }

            message.hasEarlierVersion -> {
                compare(message)
            }

            else -> {
                arrived(message.id, receipt)
            }
        }
    }

    /** The server has a message under this ID. Sent once more, it can't run again, and the answer says which version it is. */
    private suspend fun compare(message: QueuedMessage) {
        when (
            val posted =
                client.post(
                    chat,
                    message.id,
                    checkNotNull(message.body),
                    message.stopCount,
                    message.lastStop,
                )
        ) {
            is Posted.Accepted -> arrived(message.id, posted.receipt)
            Posted.Taken -> taken(message.id)
            else -> asking.begin()
        }
    }

    /** The messages of the session after [sequence], until [isEnough]. Without it, a missing one isn't there. */
    private suspend fun statuses(
        sequence: Long,
        identifyStopper: Boolean = false,
        isEnough: (List<PromptStatus>) -> Boolean,
    ): List<PromptStatus> {
        val all = mutableListOf<PromptStatus>()
        var after = sequence
        while (true) {
            val page = client.prompts(chat, after, identifyStopper = identifyStopper, readWake = true)
            latestCount = page.stopCount
            readCount = true
            all += page.items
            page.items.lastOrNull()?.let { remember(it.receipt) }
            if (after == 0L && latestSequence == null) latestSequence = 0
            val next = page.nextAfter
            if (next == null || next <= after || isEnough(all)) return all
            after = next
        }
    }

    /** Asks how the turns ended that this phone began. */
    private suspend fun observe() {
        // The live connection can miss an end, so it is asked for until it is known.
        asking.begin()
        val mine = queue.delivered
        // Refill the recent ends after reopening, including who stopped each turn.
        val after = if (ends.isEmpty()) (queue.readFrom - ENDS + 1).coerceAtLeast(0) else queue.readFrom
        val from = minOf(after, mine.minOfOrNull { checkNotNull(it.receipt).sequence - 1 } ?: Long.MAX_VALUE)
        val items =
            try {
                statuses(from, identifyStopper = true) { false }
            } catch (_: CloudFailure) {
                return
            }
        ends =
            (ends + items)
                .associateBy { it.receipt.userMessageId }
                .values
                .toList()
                .takeLast(ENDS)
        val byId = items.associateBy { it.receipt.userMessageId }
        val news = mine.filter { it.id != takenBack }.map { it to byId[it.id] }
        val begun = news.filter { (_, status) -> status?.hasBegun == true }.map { (message) -> message.id }
        val over = news.filter { (_, status) -> status == null || status.state.known?.isOver == true }
        val unread = over.filter { (message, status) -> message.id !in begun && !message.hasBegun && !status.isDone }
        // Only one that no agent ever had goes back into the queue.
        val neverBegun = unread.filter { (message) -> !(isInChat(message) ?: return) }
        val names =
            neverBegun.associate { (message, status) ->
                message.id to (again(message.id) to problem(message, status))
            }
        val lastOver = items.firstOrNull { it.state.known?.isOver != true } ?: items.lastOrNull()
        change(mustSave = false) { now ->
            // Meanwhile the person may have taken one back.
            val done = over.filter { (message) -> message.id != takenBack && now[message.id]?.state == State.Delivered }
            var next =
                now
                    .begun(
                        begun +
                            done
                                .map {
                                    it.first.id
                                }.filterNot(names::containsKey),
                    ).read(lastOver?.receipt?.sequence?.minus(1) ?: 0)
            for ((message) in done) {
                val again = names[message.id]
                next =
                    if (again == null) {
                        next.finished(message.id)
                    } else {
                        next.renamed(message.id, again.first, again.second)
                    }
            }
            val isStop =
                done.any { (message, status) ->
                    val again = names[message.id]
                    val isKnown = message.isStopped || message.isCut
                    if (again == null) !isKnown && status?.isStopOfSomeone == true else again.second == null
                }
            if (isStop) next.paused() else next
        }
        if (over.any()) asking.end()
        publish()
    }

    private suspend fun isInChat(message: QueuedMessage): Boolean? =
        if (message.id in inChat) true else signs.isInChat(message)

    private val PromptStatus.hasBegun: Boolean
        get() = begun == true || state.known == PromptState.Accepted || state.known == PromptState.Completed

    private val PromptStatus?.isDone: Boolean get() = this?.state?.known == PromptState.Completed

    private val PromptStatus.isStopOfSomeone: Boolean
        get() =
            state.known == PromptState.Cancelled && startFailed != true &&
                (cancelCause == null || cancelCause.known == CancelCause.Person)

    /** Null if it only waits again. */
    private fun problem(
        message: QueuedMessage,
        status: PromptStatus?,
    ): SendProblem? =
        when {
            status?.startFailed == true -> SendProblem.WorkspaceDidNotStart
            message.isCut -> SendProblem.NotDelivered
            message.isStopped || status?.isStopOfSomeone == true -> null
            else -> SendProblem.NotDelivered
        }

    /** Null when it starts. */
    private suspend fun start(
        workspace: Workspace?,
        count: String?,
    ): CloudFailure? {
        val isRecovery = workspace?.state?.known == WorkspaceState.Failed && workspace.recoverable == true
        isStarting = true
        workspaceBefore = workspace
        publish()
        val failure =
            try {
                client.start(chat.workspace.workspaceId, isRecovery, chat.chatId, count)
                null
            } catch (failure: CloudFailure) {
                failure.takeIf { it.reason != CloudFailure.Reason.Unreadable }
            }
        if (failure != null) {
            isStarting = false
            publish()
            return failure
        }
        scope.launch {
            // Until the workspace says how that went.
            withTimeoutOrNull(PATIENCE) { signs.workspace.first { it !== workspace } }
            isStarting = false
            look()
        }
        return null
    }

    // Stopping

    private val isBusy: Boolean get() = signs.live.value.isBusy

    private val isStopping: Boolean get() = stop == StopState.Stopping || stop == StopState.Unsure

    private fun stopEnded(state: StopState) {
        stop = state
        look()
    }

    private suspend fun sendStop(
        pending: PendingStop,
        targeted: Boolean = client.targetsStop,
    ) {
        val result =
            try {
                if (targeted) {
                    client.stop(chat, pending.epoch, checkNotNull(pending.sequence), pending.messageId)
                } else {
                    client.stop(chat, pending.epoch)
                }
            } catch (failure: CloudFailure) {
                if (targeted && failure.rejectsStopFields) {
                    // Older servers reject the extra fields. Read the very same turn before the one legacy attempt.
                    val now = readStop(pending.sequence) ?: return failStop(pending)
                    return resolveStop(pending, now, repeat = true, targeted = false)
                }
                if (failure.reason == CloudFailure.Reason.Refused) return failStop(pending)
                lost()
                underWay?.join()
                return checkResult(pending)
            }
        when (result.result) {
            "newer_turn" -> finishStop(StopNotice.NewerTurn)
            "already_finished" -> finishStop(StopNotice.AlreadyFinished)
            else -> checkResult(pending.copy(accepted = result.result == "stopped" || result.epoch > pending.epoch))
        }
    }

    private suspend fun finishStop(notice: StopNotice) {
        asking.end()
        change(mustSave = false) { it.notStopped() }
        stopNotice = notice
        stopEnded(StopState.Idle)
    }

    private suspend fun failStop(pending: PendingStop?) {
        asking.end()
        failedStop = pending
        change(mustSave = false) { it.notStopped() }
        stopEnded(StopState.Failed)
    }

    /** The server can accept cancellation long before the agent ends the turn. */
    private suspend fun accepted(
        pending: PendingStop,
        ended: Boolean,
    ) {
        val wasStopping = queue.stop?.accepted == true
        isStopKnown = true
        change(mustSave = false) {
            val stopped = if (it.stop?.accepted == true) it.copy(stop = null) else it.stopped()
            if (ended) stopped else stopped.stopping(pending.copy(accepted = true))
        }
        if (!ended) {
            asking.begin()
            return stopEnded(StopState.Stopping)
        }
        if (wasStopping) asking.end()
        stopEnded(StopState.Idle)
        if (wasStopping && signs.live.value != null && !isBusy) {
            isStopKnown = false
        } else {
            forgetStop()
        }
    }

    private fun forgetStop() {
        if (isBusy) return
        scope.launch {
            // It can still hear of the turn and then of its end.
            delay(LISTENING)
            if (!isBusy) isStopKnown = false
        }
    }

    /** Check and background reconciliation only read. A fresh tap can also send. */
    private suspend fun settleStop(
        isAsked: Boolean = false,
        repeat: Boolean = false,
    ) {
        val pending = queue.stop ?: return
        if (isAsked || underWay?.isActive == true) {
            stop = StopState.Stopping
            publish()
        }
        underWay?.join()
        checkResult(pending, repeat)
    }

    private suspend fun checkResult(
        pending: PendingStop,
        repeat: Boolean = false,
    ) {
        val before = queue.stop
        val now = readStop(pending.sequence)
        if (queue.stop !== before) return
        if (now != null) return resolveStop(pending, now, repeat)
        if (pending.accepted) return accepted(pending, ended = false)
        asking.begin()
        stopEnded(StopState.Unsure)
    }

    private suspend fun resolveStop(
        pending: PendingStop,
        now: StopSnapshot,
        repeat: Boolean,
        targeted: Boolean = client.targetsStop,
    ) {
        when (now.action(pending, repeat, targeted)) {
            StopAction.Newer -> finishStop(StopNotice.NewerTurn)
            StopAction.Finished -> finishStop(StopNotice.AlreadyFinished)
            StopAction.Stopped -> accepted(pending, ended = true)
            StopAction.Stopping -> accepted(pending, ended = false)
            StopAction.Send -> sendStop(pending, targeted)
            StopAction.Failed -> failStop(pending)
        }
    }

    private suspend fun readStop(sequence: Long?): StopSnapshot? =
        try {
            val after = minOf(queue.readFrom, sequence?.minus(1) ?: Long.MAX_VALUE)
            client.stopSnapshot(chat, after)
        } catch (_: CloudFailure) {
            null
        }

    /** Ends a message that arrived after the Stop it belonged to, unless something newer would end with it. */
    private suspend fun stopLate(message: QueuedMessage) {
        asking.begin()
        try {
            val isOnlyOne = open(message).singleOrNull()?.receipt?.userMessageId == message.id
            val receipt = checkNotNull(message.receipt)
            val stopped = isOnlyOne && client.stopLate(chat, receipt)
            change(mustSave = false) { if (stopped) it.caught(message.id) else it.letGo(message.id) }
            asking.end()
            asking.begin()
        } catch (_: CloudFailure) {
            // Asked again after the rest.
        }
    }

    /** What isn't over in the session, from everyone. */
    private suspend fun open(message: QueuedMessage): List<PromptStatus> {
        val from = minOf(queue.readFrom, checkNotNull(message.receipt).sequence - 1)
        return statuses(from) { false }.filter { it.isOpen }
    }

    private val PromptStatus.isOpen: Boolean get() = state.known?.isOver != true

    private suspend fun heard(live: LiveState?) {
        isRead.first { it }
        if (live == LiveState.Stopping && !isStopKnown && !isStopping) {
            stops++
            change(mustSave = false) { it.held() }
        }
        if (live.isRunning && !isStopKnown && !isStopping) change(mustSave = false) { it.copy(goesOn = null) }
        if (!live.isBusy) {
            if (stop == StopState.Idle) isStopKnown = false
            if (stop == StopState.Failed) stop = StopState.Idle
            if (stopNotice == StopNotice.NewerTurn) stopNotice = null
        }
        if (live.isRunning && stopNotice == StopNotice.AlreadyFinished) stopNotice = null
        asking.end()
        look()
    }

    /**
     * Takes back a message that no agent has yet, and returns what it is called from now on. The server can only stop
     * everything that waits in the session, so this works only where nothing else does.
     */
    private suspend fun takeBack(id: String): String? {
        val message = queue[id]?.takeIf { sends && !it.hasBegun } ?: return null
        takenBack = id
        try {
            if (!isCancelled(message)) return null
            val again = again(id)
            change(mustSave = false) { it.renamed(id, again, problem = null).afterEdit(latestCount) }
            return again
        } finally {
            takenBack = null
            look()
        }
    }

    private suspend fun isCancelled(message: QueuedMessage): Boolean {
        val receipt = checkNotNull(message.receipt)
        try {
            val open = open(message).singleOrNull()?.takeIf { it.receipt.userMessageId == message.id }
            if (open?.state?.known != PromptState.Queued) return false
            try {
                client.stop(chat, receipt.epoch)
            } catch (_: CloudFailure) {
                // What the server says next counts.
            }
            val result = client.prompts(chat, receipt.sequence - 1, limit = 1, readWake = true)
            latestCount = result.stopCount
            val end = result.items.singleOrNull()
            val isEnded = end?.receipt?.userMessageId == message.id && end.state.known == PromptState.Cancelled
            return isEnded && isInChat(message) == false
        } catch (_: CloudFailure) {
            return false
        }
    }

    // The request

    private val QueuedMessage.isTooLarge: Boolean
        get() {
            if (content.waitsForFiles) return false
            // The optional retry copy can be omitted when the final body is fitted.
            val request = request()
            val required =
                if (content.handoff == null && !isRetry) {
                    request
                } else {
                    request.copy(bubble = request.bubble?.copy(retryText = null))
                }
            return required.encodedWithComments(content, MOST_BYTES).encodeToByteArray().size > MOST_BYTES
        }

    private fun QueuedMessage.request(): PromptBody {
        val isAnswer = planReview != null
        return PromptBody(
            chatId = chat.chatId,
            userMessageId = id,
            expectedStopCount = stopCount,
            agentId = options.agent,
            // The answer to a plan names nothing that the plan has settled.
            model = options.model.takeUnless { isAnswer },
            effort = options.effort.takeUnless { isAnswer },
            speed = options.speed.takeUnless { isAnswer || it == PromptSpeed.Inherited },
            mode =
                when {
                    isAnswer -> PromptMode.Prompt
                    joinsTurn -> PromptMode.Steer
                    else -> null
                },
            permissionMode = options.permissionMode.takeUnless { isAnswer },
            planReview = planReview,
            prompt = content.parts,
            startedAt = createdAt,
            bubble = content.bubble,
        )
    }

    private companion object {
        /** What the server reads of one request. */
        const val MOST_BYTES = 256 * 1024
        const val ENDS = 20
        val SETTLING: Duration = 3.seconds

        /** Most of the time the live connection is there in a moment. */
        val LISTENING: Duration = 5.seconds
        val SAVE_AGAIN: Duration = 10.seconds
        val FIRST_WAIT: Duration = 2.seconds
        val LONGEST_WAIT: Duration = 60.seconds

        /** However long the server asks for. */
        val LONGEST_HOLD: Duration = 5.minutes
        val PATIENCE: Duration = 2.minutes
    }
}
