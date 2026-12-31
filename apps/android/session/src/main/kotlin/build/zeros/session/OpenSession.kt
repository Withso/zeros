package build.zeros.session

import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerSession
import build.zeros.composer.SessionNews
import build.zeros.composer.StopLook
import build.zeros.composer.over.CompactLook
import build.zeros.core.AgentId
import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceState
import build.zeros.core.above.ChatDesk
import build.zeros.core.above.DeskEvent
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.core.asks.Question
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import build.zeros.core.composer.DraftMove
import build.zeros.core.composer.DraftRevision
import build.zeros.core.composer.Pill
import build.zeros.core.composer.SlashCommand
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.composer.commands
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.core.link.compact
import build.zeros.core.pulls.AgentJob
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomState
import build.zeros.core.send.ChatSender
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PermissionMode
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendResult
import build.zeros.core.send.StopState
import build.zeros.core.send.SubmittedDraft
import build.zeros.core.send.WaitReason
import build.zeros.core.send.answer
import build.zeros.core.send.choice
import build.zeros.core.send.followedBy
import build.zeros.core.send.message
import build.zeros.core.send.options
import build.zeros.core.sharedCheckoutPath
import build.zeros.core.transcripts.Handoff
import build.zeros.session.above.AboveNotice
import build.zeros.session.above.AboveState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.util.UUID

/** What the message field asks the screen to show. */
internal sealed interface Shown {
    data class Tile(
        val content: TileContent,
    ) : Shown

    data class Named(
        val pill: Pill,
        val wasWriting: Boolean,
    ) : Shown
}

/** One session, as its message field sees it. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class OpenSession(
    private val home: OrganizationHome,
    private val chat: ChatAddress,
    private val fields: SessionFields,
    /** Ends when the person goes to another organization. */
    private val scope: CoroutineScope,
    /** Ends with the account. What the person wrote is in good hands before that, or back in the field. */
    private val lasting: CoroutineScope,
) : ComposerSession {
    private val composers = fields.composers
    private val workspaceId = chat.workspace.workspaceId
    private val rooms = home.rooms.open(workspaceId)
    private val link = home.links.open(workspaceId)

    /** Not after the access to the workspace ended, even if it came back later. */
    val isCurrent: Boolean get() = home.links.open(workspaceId) === link && home.rooms.open(workspaceId) === rooms
    private val showing = Channel<Shown>(Channel.CONFLATED)
    private val compacting = MutableStateFlow(CompactLook.Ready)

    /** For the screen that is there. Without one, nothing is shown. */
    val shown: Flow<Shown> = showing.receiveAsFlow()

    val desk: ChatDesk = home.desk(workspaceId, chat.chatId)

    private val asking = Channel<DeskEvent>(Channel.UNLIMITED)

    /** What the desk wants from the screen, which can come later. */
    val events: Flow<DeskEvent> = asking.receiveAsFlow()

    init {
        scope.launch {
            desk.events.collect {
                // Words come back also when nobody looks.
                if (it is DeskEvent.Returned) giveBack(Draft(Words(it.text), handoff = it.handoff))
                asking.send(it)
            }
        }
    }

    /** The cards on screen. After the phone was turned, that is another one. */
    var cards: SessionCards? = null

    /** What the person has half done in the cards above the field. */
    val above: AboveState = AboveState(desk::written) { giveBack(Draft(Words(it))) }

    private val stop: Flow<StopLook?> =
        combine(desk.state, home.workspace(workspaceId)) { desk, workspace ->
            stop(desk, isMaking = workspace?.state?.known == WorkspaceState.Creating)
        }

    override val workspaceTools get() = rooms.tools

    override val news: StateFlow<SessionNews> =
        combine(
            rooms.state,
            link.frames.commands(chat.chatId).onStart { emit(emptyList()) },
            compacting,
            stop,
            desk.state.flatMapLatest { desk ->
                above
                    .asksForWords(
                        desk.asks.waiting
                            .firstOrNull()
                            ?.takeIf { it.mayAnswer },
                    ).map {
                        it to
                            desk.send.isFull
                    }
            },
        ) { state, commands, compact, stop, (asksForWords, isFull) ->
            news(state.room(chat.chatId), commands, compact, stop, asksForWords, isFull)
        }.stateIn(
            scope,
            SharingStarted.WhileSubscribed(),
            news(
                rooms.state.value.room(chat.chatId),
                emptyList(),
                compacting.value,
                stop(desk.state.value, isMaking = false),
                asksForWords = false,
                isFull = desk.state.value.send.isFull,
            ),
        )

    private fun news(
        room: Room?,
        commands: List<SlashCommand>,
        compact: CompactLook,
        stop: StopLook?,
        asksForWords: Boolean,
        isFull: Boolean,
    ) = SessionNews(
        title = room?.title.orEmpty(),
        hint =
            when {
                asksForWords -> ComposerHint.Answer
                room?.isNew == true -> ComposerHint.NewChat
                else -> ComposerHint.FollowUp
            },
        stop = stop,
        agent = room?.agentId,
        last =
            room?.last?.copy(
                speed =
                    desk.sender.state.value
                        .confirmedSpeed(room.recordedSpeed, room.recordedAt),
            ) ?: desk.sender.state.value.pendingChoice,
        speedSoFar = speedSoFar,
        commands = commands,
        compact = compact.takeIf { room?.agentId != null && !room.isNew },
        // An answer doesn't wait with the messages.
        isFull = isFull && !asksForWords,
    )

    private fun stop(
        desk: DeskState,
        isMaking: Boolean,
    ): StopLook? {
        val front =
            desk.asks.waiting
                .firstOrNull()
                ?.takeIf { it.mayAnswer }
                ?.ask
        val waiting = desk.send.rows.filter { it.reason == WaitReason.Workspace }
        return when {
            // Nothing works then, and Reject ends it.
            front is Plan -> null

            desk.send.stop == StopState.Stopping -> StopLook.Stopping

            // The first start of a workspace takes long, so that can be stopped.
            isMaking && waiting.any { it.isOnServer } -> StopLook.Ready

            // Nothing works while the first message waits in the card, whose menu takes it back.
            desk.send.canStop && (waiting.isEmpty() || desk.send.outgoing.any()) -> StopLook.Ready

            else -> null
        }
    }

    override val speedSoFar: PromptSpeed?
        get() {
            val room = rooms.state.value.room(chat.chatId)
            return desk.sender.state.value
                .speedSoFar(room?.recordedSpeed, room?.recordedAt)
        }

    override val asked: String? get() = above.seen

    override fun delivery(
        choice: AgentChoice?,
        asked: String?,
        unavailable: Boolean,
    ): suspend (Draft, String?) -> Boolean {
        val stopNumber = desk.sender.state.value.stopNumber
        val reopen =
            rooms.state.value
                .room(chat.chatId)
                ?.isClosed == true
        val target = if (unavailable) choice?.options else options(choice)
        // A previous draft save can finish after the card has left the screen.
        val ask =
            desk.state.value.asks.waiting
                .firstOrNull()
                ?.ask
                ?.takeIf { it.id == asked }
        val question = (ask as? Question)?.let { above.drafts.of(it) }
        val unchanged = question?.unchanged()
        val answering = ask is Plan || question?.takesFieldWords == true
        return { message, rest ->
            var answered = false
            val accepted =
                unlessLeft(false) {
                    val content = message.message(checkoutPath())
                    val answer = content.answer
                    if (answering && answer != null) {
                        val front =
                            desk.state.value.asks.waiting
                                .firstOrNull() ?: return@unlessLeft false
                        if (front.ask != ask || !front.mayAnswer || front.delivery is Delivery.Answering ||
                            (ask is Question && above.drafts.of(ask) !== question) || unchanged?.invoke() == false
                        ) {
                            return@unlessLeft false
                        }
                        if (!above.answer(answer, front) { desk.answer(front.ask.id, it) }) return@unlessLeft false
                        answered = true
                        composers.letGo(message)
                        return@unlessLeft true
                    }
                    isSent(
                        content,
                        target,
                        unavailable = unavailable,
                        submitted = SubmittedDraft(rest, stopNumber),
                        reopen = reopen,
                    )
                }
            if (!accepted) giveBack(message)
            // Answers bypass the send queue, so the normal draft writer still has to clear them.
            accepted && !answered
        }
    }

    fun editing(draft: Draft): Draft {
        val transcript = home.chats.open(workspaceId, chat.chatId).displayed
        val expected = transcript?.let(desk.sender::editingHistory)
        return draft.copy(expectedRevision = transcript?.revision ?: -1, expectedHistory = expected)
    }

    /** Says the message [id] of the session in other words. The session goes on from there. */
    suspend fun sayAgain(
        id: String,
        message: Draft,
        choice: AgentChoice?,
        rest: String?,
        onRefused: (Draft) -> Boolean,
    ): Boolean {
        val target = options(choice)
        val accepted =
            unlessLeft(false) {
                isSent(
                    desk.sender.preparedEdit(message).message(checkoutPath()),
                    target,
                    replaces = id,
                    submitted = SubmittedDraft(rest),
                )
            }
        if (!accepted && !onRefused(message)) {
            composers.drafts.change(chat) { it.copy(revision = DraftRevision(id, true, message, choice)) }
        }
        return accepted
    }

    /**
     * What a button of the workspace asks the agent to do. Its words aren't the person's, so they never come into the
     * field: false when it couldn't be taken.
     */
    suspend fun give(job: AgentJob): Boolean {
        val options = options() ?: return false
        val id = job.messageId ?: return desk.sender.send(job.message, options) is SendResult.Saved
        // A tap on Send can still be waiting for files, or saving that message to this queue.
        composers.awaitUploads(chat)
        composers.drafts.awaitSubmission(chat)
        // A chat deletion on another device can precede the next scheduled list refresh.
        val room = rooms.state.value.room(chat.chatId) ?: return false
        if (!room.isNew && !rooms.refresh()) return false
        val sessions = rooms.state.value
        if (!isCurrent || sessions.isGone || sessions.room(chat.chatId)?.isClosed != false) return false
        return desk.sender.send(job.message, options, id = id) is SendResult.Saved
    }

    /** [otherwise] when the person went to another organization before there was an answer. */
    private suspend fun <T> unlessLeft(
        otherwise: T,
        work: suspend () -> T,
    ): T =
        try {
            work()
        } catch (_: CancellationException) {
            currentCoroutineContext().ensureActive()
            otherwise
        }

    /** Writing in a closed session opens it again. Why it couldn't be sent says the screen. */
    private suspend fun isSent(
        content: MessageContent,
        options: SendOptions?,
        replaces: String? = null,
        unavailable: Boolean = false,
        submitted: SubmittedDraft? = null,
        reopen: Boolean = false,
    ): Boolean {
        if (options == null) return false
        val result =
            desk.sender.send(
                content,
                options,
                replaces = replaces,
                unavailable = unavailable,
                submitted = submitted,
                reopen = reopen,
            )
        if (result is SendResult.Saved || result == SendResult.Empty) {
            if (result is SendResult.Saved && replaces == null) above.sent = result.id
            above.isNotSaved = false
            return true
        }
        // The card of the messages says when no more can wait.
        if (result == SendResult.NotSaved) above.isNotSaved = true
        return false
    }

    /** The words of a message that waits, changed in the field. */
    suspend fun save(
        id: String,
        message: Draft,
        options: SendOptions,
        rest: String?,
        onRefused: (Draft) -> Boolean,
    ): Boolean {
        val result =
            unlessLeft(SendResult.NotSaved) {
                val content = desk.sender.preparedEdit(message).message(checkoutPath())
                desk.sender.saveEdit(content, options, id, SubmittedDraft(rest))
            }
        if (result is SendResult.Saved) return true
        val isOpen = with(desk.sender.state.value) { editing == id && rows.any { it.message.id == id } }
        if (!isOpen) {
            giveBack(message)
        } else if (!onRefused(message)) {
            composers.drafts.change(chat) { it.copy(revision = DraftRevision(id, false, message, options.choice)) }
        }
        when (result) {
            SendResult.TooLarge -> above.say(AboveNotice.TooLarge)
            SendResult.NotSaved -> above.isNotSaved = desk.state.value.send.isPhoneFull
            else -> Unit
        }
        return false
    }

    /** The message [id] as it waits, to be changed. Null if it can't be any more. */
    fun edit(id: String): Deferred<QueuedMessage?> = scope.async { desk.sender.edit(id) }

    fun tell(what: suspend ChatSender.() -> Unit) {
        scope.launch { desk.sender.what() }
    }

    /** The person goes to another organization, and no card shows any more that an answer didn't arrive. */
    fun end(): Unit = desk.unconfirmed.forEach { giveBack(Draft(Words(it))) }

    /** What couldn't go stands in the field again, before what was written since. */
    fun giveBack(message: Draft) {
        composers.drafts.change(chat) { message.followedBy(it) }
    }

    /** Begins a session with a plan of this one. */
    fun implement(plan: DeskEvent.NewChat) {
        val id = rooms.start()
        val message = plan.content.message
        lasting.launch {
            val isSent =
                unlessLeft(false) {
                    val start = options(newChat = true) ?: return@unlessLeft false
                    val options = (plan.options ?: start).copy(permissionMode = PermissionMode.FullAccess, speed = null)
                    val sender = home.desk(workspaceId, id).sender
                    sender.send(message.message(checkoutPath()), options) is SendResult.Saved
                }
            if (!isSent) composers.drafts.change(chat.copy(chatId = id)) { message.followedBy(it) }
        }
    }

    /** What the session ran with, or what a new one begins with while nobody knows the agents of the workspace. */
    private fun options(
        choice: AgentChoice? = null,
        newChat: Boolean = false,
    ): SendOptions? {
        val room = rooms.state.value.room(chat.chatId)
        if (newChat || room?.isNew != false) {
            val agents = composers.agentsFor(chat, link)
            if (agents != null) return agents.choice?.let { (choice ?: it).options }
        }
        return choice?.options ?: room?.last?.options ?: SendOptions(room?.agent?.known ?: AgentId.Claude)
    }

    private suspend fun checkoutPath(): String? = home.workspace(workspaceId).first()?.sharedCheckoutPath

    override suspend fun checkAfterUpload(): Boolean {
        var wait = 2_000L
        while (isCurrent && !rooms.refresh()) {
            if (rooms.state.value.isGone) return false
            delay(wait)
            wait = (wait * 2).coerceAtMost(60_000L)
        }
        return isCurrent && chat.chatId !in rooms.deleted.value && !rooms.state.value.isGone
    }

    override fun writing(): Unit = desk.sender.cancelPlan()

    override fun stopAgent(): Unit = desk.stop()

    override fun startWorkspace(): Unit = ask { home.start(workspaceId) }

    override fun compact() {
        val agent =
            rooms.state.value
                .room(chat.chatId)
                ?.agentId ?: return
        if (compacting.value == CompactLook.Running) return
        compacting.value = CompactLook.Running
        scope.launch {
            compacting.value =
                try {
                    // The agent works while it makes room. One that works already refuses.
                    link.compact(chat.chatId, agent) { isWorking.dropWhile { it }.first { it } }
                    isWorking.first { !it }
                    CompactLook.Ready
                } catch (_: CloudFailure) {
                    CompactLook.Failed
                }
        }
    }

    override fun startChat(choice: AgentChoice?) = start(newChat(), choice)

    fun startSideChat(handoff: Handoff) {
        val next = newChat()
        composers.drafts.change(next) { it.copy(handoff = handoff) }
        start(next, null)
    }

    override fun switchAgent(
        choice: AgentChoice,
        isEdit: Boolean,
        read: () -> Draft,
        queuedId: String?,
        onResult: (ChatAddress?) -> Unit,
    ) {
        if (!rooms.state.value.rights.canStart) {
            onResult(null)
            return
        }
        val next = newChat()
        lasting.launch {
            composers.awaitImports(chat)
            val take: (suspend (DraftMove) -> Boolean)? =
                queuedId?.let { id ->
                    { message -> desk.sender.moveEdit(id, message) }
                }
            val saved =
                unlessLeft(false) {
                    composers.drafts.move(chat, next, isEdit, read, take).await()
                }
            if (!saved) {
                onResult(null)
                above.isNotSaved = true
                return@launch
            }
            above.isNotSaved = false
            val selected = read().choice ?: choice
            onResult(next)
            start(next, selected)
        }
    }

    private fun newChat() = chat.copy(chatId = UUID.randomUUID().toString())

    private fun start(
        next: ChatAddress,
        choice: AgentChoice?,
    ) {
        if (choice != null) composers.begin(next, choice.copy(speed = null))
        if (home.currentWorkspace(workspaceId)?.state?.known != WorkspaceState.Creating) composers.pick(next)
        rooms.start(next.chatId)
    }

    private val quotes = Channel<String>(Channel.CONFLATED)
    val quoted: Flow<String> = quotes.receiveAsFlow()

    override fun open(content: TileContent) {
        if (content !is TileContent.Quote) {
            showing.trySend(Shown.Tile(content))
            return
        }
        val id = content.chatId ?: chat.chatId
        if (rooms.state.value.room(id) == null) {
            above.say(AboveNotice.ChatGone)
            return
        }
        fields.session(home, chat.copy(chatId = id)).quotes.trySend(content.messageId)
        if (id != chat.chatId) rooms.show(id)
    }

    override fun open(
        pill: Pill,
        wasWriting: Boolean,
    ) {
        showing.trySend(Shown.Named(pill, wasWriting))
    }

    private val isWorking = rooms.state.map { it.room(chat.chatId)?.state == RoomState.Working }

    /** What the workspace is and does says how this went. */
    private fun ask(work: suspend () -> Unit) {
        scope.launch {
            try {
                work()
            } catch (_: CloudFailure) {
                // The person can ask once more.
            }
        }
    }
}
