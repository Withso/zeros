package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.AskNotice
import build.zeros.core.asks.AskSession
import build.zeros.core.asks.AsksState
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FollowUp
import build.zeros.core.asks.Form
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Plan
import build.zeros.core.asks.PlanResult
import build.zeros.core.asks.Question
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.asks.isSameRequest
import build.zeros.core.asks.wordsIn
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Writers
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.home.isAtRest
import build.zeros.core.home.machineFailed
import build.zeros.core.known
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceConnection
import build.zeros.core.live.LiveState
import build.zeros.core.send.ChatSender
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendPlace
import build.zeros.core.send.SendResult
import build.zeros.core.send.SendState
import build.zeros.core.send.sideChatRetry
import build.zeros.core.trouble.Compaction
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.trouble.TurnRecord
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

/** What a [ChatDesk] hears about its session from the rest of the app. */
internal class DeskSigns(
    /** Null while the server doesn't say, which is never the same as idle. */
    val live: StateFlow<LiveState?>,
    val workspace: StateFlow<Workspace?>,
    /** False as long as [workspace] is only what an earlier start of the app saved. */
    val isListed: StateFlow<Boolean>,
    val isOnline: StateFlow<Boolean>,
    val isCloudOff: StateFlow<Boolean>,
    /** Reads [workspace] again. */
    val askWorkspace: () -> Unit,
)

/**
 * The place where a person deals with one session: what its agent asks, what waits to be sent, what went wrong, and
 * what helps. An answer that was given goes on without a screen.
 *
 * Everything here runs on the one thread of the account.
 */
public class ChatDesk internal constructor(
    public val chat: ChatAddress,
    private val viewerId: String,
    private val writers: Writers,
    /** For all that a person does with messages. */
    public val sender: ChatSender,
    private val openChat: () -> Chat,
    private val link: WorkspaceConnection,
    private val client: CloudClient,
    private val signs: DeskSigns,
    private val putAway: KeptPutAway,
    accountScope: CoroutineScope,
    private val clock: Clock,
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    private val scope = accountScope + SupervisorJob(accountScope.coroutineContext.job)
    private val mutableState = MutableStateFlow(DeskState())
    public val state: StateFlow<DeskState> = mutableState.asStateFlow()

    /** Also applies after write access ends, when the live questions are no longer followed. */
    public val hiddenPlans: Flow<List<String>> =
        putAway.state
            .filterNotNull()
            .map { it.of(chat.chatId).run { plans + pendingPlans } }
            .distinctUntilChanged()

    private val mutableEvents = Channel<DeskEvent>(Channel.UNLIMITED)
    public val events: Flow<DeskEvent> = mutableEvents.receiveAsFlow()

    private class Current(
        val visit: Visit,
        val scope: CoroutineScope,
    )

    private var current: Current? = null

    /** Answers to questions that didn't arrive before the last visit was over. */
    private var undelivered = emptyList<AskSession.Entry>()
    private var leaving: Job? = null
    private val visit: Visit? get() = current?.visit

    /** What the composer would send with now. */
    private var composer: () -> SendOptions? = { null }

    /** What the last turn that was seen runs with. */
    private var latest: SendOptions? = null

    private var owner: String? = null

    /** By its wire name, the one whose questions the link has to bring. */
    private val agent = MutableStateFlow<String?>(null)

    private val commands = mutableSetOf<String>()

    /** Who asked, for an answer that goes on when the ask is gone. */
    private val askers = HashMap<String, AgentId>()

    /** The last messages of this phone, with the files that the session doesn't show. */
    private val contents = LinkedHashMap<String, MessageContent>()
    private var doing: Action? = null
    private var refusedCompact: String? = null

    private val followUps =
        FollowUpSends(
            chatId = chat.chatId,
            sender = sender,
            putAway = putAway,
            options = ::options,
            keepForRetry = { visit?.asks?.keepForRetry(it) == true },
            returned = { mutableEvents.trySend(DeskEvent.Returned(it, hadFiles = false)) },
        )

    /** The messages that the session has, for the queue. */
    private var shown = emptySet<String>()
    private var isQueueRead = false

    private val resetAt = MutableStateFlow<Long?>(null)

    init {
        scope.launch {
            combine(sender.foreground, resetAt, ::Pair).collectLatest { (screen, at) ->
                if (screen == null || at == null) return@collectLatest
                look()
                val left = at - clock.millis()
                if (left > 0) {
                    delay(left)
                    look()
                }
            }
        }
        scope.launch {
            with(signs) { merge(live, workspace, isListed, isOnline, isCloudOff, putAway.state) }.collect { look() }
        }
        scope.launch {
            sender.state.collect { state ->
                visit?.note(state)
                remember(state)
                look()
            }
        }
        scope.launch {
            val pending =
                putAway
                    .restored()
                    .of(chat.chatId)
                    .deciding
            val loaded = sender.state.first { it.isReady }
            for ((askId, draft) in pending) {
                if (loaded.decisions.none { it.decision.id == draft.id }) draft.words?.let(::giveBack)
                putAway.changeLoaded { it.clearDecision(chat.chatId, askId, draft) }
            }
            sender.state.collect {
                followUps.follow(it, shown)
                if (isQueueRead) return@collect
                // Before that, a decision whose note is still to be sent could have left the queue unseen.
                isQueueRead = true
                sender.shows(shown)
            }
        }
    }

    /** A visit reads the saved forms before it starts listening for questions. */
    public fun written(form: Form): Map<String, String> {
        val saved =
            putAway.state.value
                ?.of(chat.chatId)
                ?.forms
                ?.get(form.id)
        return saved?.forForm(form)?.words.orEmpty()
    }

    public fun picks(question: Question): Map<String, Pick> {
        val saved =
            putAway.state.value
                ?.of(chat.chatId)
                ?.questions
                ?.get(question.id) ?: return emptyMap()
        if (!saved.matches(question)) return emptyMap()
        return saved.choices.mapValues { (id, options) -> Pick(options, saved.words[id]) }
    }

    public fun remember(
        question: Question,
        picks: Map<String, Pick>,
    ) {
        scope.launch {
            val waiting =
                visit
                    ?.asks
                    ?.state
                    ?.value
                    ?.waiting
                    .orEmpty()
            if (waiting.none { it.mayAnswer && question.isSameRequest(it.ask) }) return@launch
            putAway.change { it.withQuestion(question, picks) }
        }
    }

    public fun write(
        form: Form,
        words: Map<String, String>,
    ) {
        scope.launch {
            val waiting =
                visit
                    ?.asks
                    ?.state
                    ?.value
                    ?.waiting ?: return@launch
            if (waiting.none { it.mayAnswer && form.isSameRequest(it.ask) }) return@launch
            putAway.change { it.withForm(form, words) }
        }
    }

    // On screen

    /**
     * Keeps all of this up to date until it is cancelled. The app calls it while the session is on screen, beside
     * [Chat.stayCurrent]. [options] is what the composer would send with now, for a message that is sent from here. It
     * is called on the thread of the account. [agent] is whose session it is, as the server writes that, for one whose
     * messages don't say it.
     */
    public suspend fun attend(
        agent: String? = null,
        options: () -> SendOptions? = { null },
    ): Nothing =
        withContext(scope.coroutineContext.minusKey(Job)) {
            owner = agent
            val visit = visit()
            leaving?.cancel()
            composer = options
            visit.screens++
            try {
                coroutineScope {
                    val chat = openChat()
                    launch {
                        signs.workspace
                            .map { it?.state?.known == WorkspaceState.Stopped }
                            .distinctUntilChanged()
                            .collect { asleep -> sender.readWake(asleep) }
                    }
                    launch { visit.follow(chat) }
                    launch { visit.listen() }
                    launch { visit.askForEnds(chat) }
                    launch { visit.askForLogins(::logins) }
                    launch { keepLink() }
                    awaitCancellation()
                }
            } finally {
                visit.screens--
                if (composer === options) composer = { null }
                if (visit.screens == 0) leave()
            }
        }

    private suspend fun visit(): Visit {
        visit?.let { return it }
        val kept = putAway.restored().of(chat.chatId)
        // Another screen can have been faster.
        visit?.let { return it }
        val visitScope = scope + SupervisorJob(scope.coroutineContext.job)
        val asks = AskSession(chat.chatId, link, visitScope, clock, kept.plans.toSet(), viewerId, commands, newId)
        asks.queuedDecision = { id ->
            sender.state.value.decisions
                .any { it.decision.id == id }
        }
        asks.onAnswer = { ask, answer, id ->
            when {
                ask is Question && answer is Answer.Picks -> {
                    val picks =
                        ask.items.filterNot { it.isSecret }.associate { item ->
                            val pick = answer.picks.getValue(item.id)
                            item.id to if (item.suggestion == pick.words) pick.copy(words = null) else pick
                        }
                    putAway.changeLoaded { it.withQuestion(ask, picks) }
                }

                ask is Plan -> {
                    putAway.changeLoaded { it.deciding(ask, id, ask.wordsIn(answer)) }
                }
            }
        }
        asks.onAccepted = { ask, answer -> putAway.changeLoaded { it.consume(ask, answer) } }
        asks.onReturned = { ask, answer ->
            // Forms still need their own recovery. The session gives back ordinary question and plan words.
            if (ask is Plan || (ask is Question && answer is Answer.Picks)) {
                putAway.changeLoaded { it.consume(ask, answer) }
            }
        }
        asks.decided(kept.pendingPlans)
        asks.restrict { _, _ -> false }
        visitScope.launch { followRights(asks) }
        asks.takeOver(undelivered)
        undelivered = emptyList()
        val visit =
            Visit(
                asks = asks,
                viewerId = viewerId,
                sender = sender,
                signs = signs,
                clock = clock,
                dismissed = {
                    putAway.state.value
                        ?.keys(chat.chatId, it)
                        .orEmpty()
                },
                onShown = ::shows,
                onNews = ::look,
            )
        current = Current(visit, visitScope)
        visitScope.launch {
            asks.state.collect { state ->
                putAway.change {
                    val active = if (asks.awaitingReceipt) state.copy(isComplete = false) else state
                    val drafts = it.keepQuestions(chat.chatId, active, ::giveBack)
                    val next =
                        if (state.hiddenPlans.isEmpty()) drafts else drafts.withPlans(chat.chatId, state.hiddenPlans)
                    next.keepForms(chat.chatId, active, ::giveBack)
                }
                look()
            }
        }
        // These two end when the visit does, but only after the last one of them.
        scope.launch {
            sender.state.first { it.isReady }
            asks.followUps.collect {
                if (this@ChatDesk.visit === visit) followUps.hasCard(it)
                scope.launch { send(it) }
            }
        }
        scope.launch { asks.returned.collect(::giveBack) }
        return visit
    }

    /** What nobody saw for a while would only flash when the session is opened again. No words go with it. */
    private fun leave() {
        leaving =
            scope.launch {
                delay(Visit.AWAY)
                val ended = current ?: return@launch
                current = null
                undelivered = ended.visit.asks.leave(queuedPlans(ended.visit.asks.state.value))
                followUps.leave()
                ended.scope.cancel()
                look()
            }
    }

    /**
     * The words of answers that nobody confirmed yet. Without the ones that the queue has. Whoever leaves this for good
     * takes them along, because they stand nowhere else.
     */
    public val unconfirmed: List<String>
        get() {
            val asks = state.value.asks
            val queued = queuedPlans(asks)
            val stored = putAway.state.value?.of(chat.chatId)
            val kept =
                stored?.questions.orEmpty().keys +
                    stored
                        ?.deciding
                        .orEmpty()
                        .filterValues { it.id != null }
                        .keys
            return asks.unconfirmed
                .filterKeys { it !in queued && it !in kept }
                .values
                .map(AttachmentPolicy::withNames)
        }

    /** The session is ending. Transfer live plan notes to the composer once, including on an organization switch. */
    public fun takeUnconfirmed(): List<String> {
        val words = unconfirmed
        val saved = putAway.state.value?.of(chat.chatId) ?: return words
        for ((id, note) in saved.deciding) {
            if (note.id == null && note.words == state.value.asks.unconfirmed[id]) {
                putAway.changeLoaded { it.clearDecision(chat.chatId, id, note) }
            }
        }
        return words
    }

    /** Null when nobody knows. */
    private suspend fun logins(): Set<AgentId>? =
        try {
            client
                .agentOptions(chat.workspace.workspaceId)
                .agents
                .filter { it.available }
                .mapNotNullTo(HashSet()) { agent -> AgentId.entries.find { it.wireName == agent.id } }
        } catch (_: CloudFailure) {
            null
        }

    private suspend fun shows(messageIds: Set<String>) {
        if (putAway
                .restored()
                .of(chat.chatId)
                .pendingPlans
                .isNotEmpty()
        ) {
            putAway.change { it.shown(chat.chatId, messageIds) }
        }
        shown = messageIds
        if (isQueueRead) sender.shows(messageIds)
    }

    /** The worker can replay an approval before it says whose turn is running. */
    private suspend fun followRights(asks: AskSession) {
        combine(signs.workspace, asks.parkedTurn, ::Pair).collectLatest { (workspace, turn) ->
            var mine: String? = null

            fun mayAnswer(
                actor: String?,
                parked: String?,
            ): Boolean {
                if (workspace == null || !signs.workspace.value.mayAnswer()) return false
                if (actor != null) return actor == viewerId
                return signs.workspace.value?.canExecute == null || (parked != null && parked == mine)
            }
            val privateChat =
                workspace?.creatorUserId == viewerId && workspace.following == null && workspace.canExecute == null
            asks.restrict(privateChat, ::mayAnswer)
            if (workspace?.canExecute == true && turn != null && writers.isMine(chat, turn)) {
                mine = turn
                asks.restrict(privateChat, ::mayAnswer)
            }
        }
    }

    /** A failed wake still needs its plan card so its owner can try again. */
    private fun Workspace?.mayAnswer(): Boolean {
        val access = this?.takeIf { it.archivedAt == null }?.access(viewerId)
        return (access as? WorkspaceAccess.Available)?.canExecute == true
    }

    /** The server lets nobody in who only reads. */
    private suspend fun keepLink() {
        val isAllowed = signs.workspace.map { it.mayAnswer() }
        combine(isAllowed, agent, ::Pair).distinctUntilChanged().collectLatest { (isAllowed, agent) ->
            if (!isAllowed) return@collectLatest
            if (agent == null) link.stayOpen() else link.stayOpen(chat.chatId, agent)
        }
    }

    // What the person does

    private fun giveBack(words: String) {
        val text = AttachmentPolicy.withNames(words)
        mutableEvents.trySend(DeskEvent.Returned(text, hadFiles = text != words))
    }

    /** Does nothing while the ask has an answer on its way. */
    public fun answer(
        askId: String,
        answer: Answer,
        expected: WaitingAsk? =
            state.value.asks.waiting
                .find { it.ask.id == askId },
    ) {
        scope.launch {
            val waiting = shownAsks().waiting.find { it.ask.id == askId }
            if (expected != null && waiting != expected) {
                if (waiting?.ask != expected.ask || waiting.delivery != Delivery.Answering(answer)) {
                    expected.ask.wordsIn(answer)?.let(::giveBack)
                }
                return@launch
            }
            val asks = visit?.asks ?: return@launch
            if (waiting?.delivery is Delivery.Answering) return@launch
            waiting
                ?.ask
                ?.agent
                ?.known
                ?.let { askers[askId] = it }
            asks.answer(askId, answer, waiting)
        }
    }

    /** Sends the answer that didn't arrive once more. */
    public fun retry(
        askId: String,
        expected: WaitingAsk? =
            state.value.asks.waiting
                .find { it.ask.id == askId },
    ) {
        scope.launch {
            if (expected == null || expected.ask.id != askId || expected !in shownAsks().waiting) return@launch
            val asks = visit?.asks ?: return@launch
            val isKnown =
                asks.state.value.waiting
                    .any { it.ask.id == askId && it.delivery is Delivery.NotDelivered }
            val stuck =
                sender.state.value.decisions
                    .find { it.isStuck && it.decision.matches(expected) }
            if (isKnown || stuck == null) {
                asks.retry(askId, expected)
            } else if (asks.state.value.waiting
                    .any { it.ask.id == askId }
            ) {
                followUps.retry(stuck)
            }
        }
    }

    public fun dismiss(notice: AskNotice) {
        scope.launch { visit?.asks?.dismiss(notice.id) }
    }

    /** Ends the turn that runs. */
    public fun stop() {
        val turn = visit?.turn?.takeUnless { it.hasEnded }
        scope.launch { sender.stop(turn?.id, turn?.joined.orEmpty()) }
    }

    /**
     * Does what helps against [trouble], which has to be the one on screen. What core can't do comes back in [events],
     * and so does what didn't work.
     */
    public fun act(
        trouble: Trouble,
        action: Action,
    ) {
        scope.launch {
            // A second tap was for the same thing.
            if (state.value.trouble != trouble || doing != null || !trouble.offers(action)) return@launch
            when (action) {
                Action.ChooseModel, Action.NewChat -> {
                    mutableEvents.send(DeskEvent.Asked(trouble, action))
                }

                Action.Dismiss -> {
                    if (trouble is Trouble.Dismissible) {
                        putAway.change { it.with(trouble, chat.chatId, visit?.turn?.id) }
                    }
                    if (trouble is Trouble.WorkLost) forgetLostWork()
                }

                else -> {
                    doing = action
                    look()
                    val isDone = help(trouble, action)
                    doing = null
                    look()
                    if (!isDone) mutableEvents.send(DeskEvent.NotDone(trouble, action))
                }
            }
        }
    }

    private fun Trouble.offers(action: Action) =
        action in actions || (action == Action.TryAgain && Action.ChooseModel in actions)

    private suspend fun help(
        trouble: Trouble,
        action: Action,
    ): Boolean {
        val messageId = trouble.messageId
        if (trouble is Trouble.UsageLimit && trouble.canPlan &&
            (action == Action.TryAgain || action == Action.Continue)
        ) {
            if (trouble.planned) {
                sender.cancelPlan()
                return true
            }
            return sendAgain(
                trouble.turnId,
                retry = action == Action.TryAgain,
                continuing = action == Action.Continue,
                later = trouble,
            )
        }
        return when (action) {
            Action.TryAgain -> {
                val retry =
                    trouble is Trouble.ModelUnavailable || (trouble is Trouble.UsageLimit && trouble.until != null) ||
                        (trouble is Trouble.StoppedWorking && visit?.turn?.hasFollowUp == true)
                messageId != null &&
                    sendAgain(messageId, retry = retry, choseModel = trouble is Trouble.ModelUnavailable)
            }

            Action.Continue -> {
                messageId?.let { sendAgain(it, continuing = true) } ?: send(MessageContent(CONTINUE))
            }

            Action.Start -> {
                start(isRecovery = false) && (messageId == null || sendAgain(messageId, isAsked = false))
            }

            Action.Recover -> {
                start(isRecovery = true) && (messageId == null || sendAgain(messageId, isAsked = false))
            }

            Action.Compact -> {
                messageId != null && makeRoom(messageId)
            }

            Action.SignIn -> {
                trouble is Trouble.ToolSignIn && openSignIn(trouble.serverId)
            }

            else -> {
                false
            }
        }
    }

    /** As a new message. True as well when the message field has to help. */
    private suspend fun sendAgain(
        messageId: String,
        isAsked: Boolean = true,
        continuing: Boolean = false,
        retry: Boolean = false,
        choseModel: Boolean = false,
        selected: SendOptions? = options(agent = null, joinsTurn = false),
        message: SentBefore? = visit?.message(messageId)?.let(::SentBefore),
        later: Trouble.UsageLimit? = null,
        afterCompact: Boolean = false,
    ): Boolean {
        val speed = message?.options?.speed ?: sender.state.value.sentSpeeds[messageId]
        val target =
            when {
                continuing || later != null || afterCompact || speed == null -> {
                    selected
                }

                speed == PromptSpeed.Inherited && !choseModel -> {
                    selected?.copy(speed = speed)
                }

                choseModel || (message?.options?.model != null && message.options?.model != selected?.model) -> {
                    if (speed.isOn && selected?.speed == null) selected?.copy(speed = PromptSpeed.Off) else selected
                }

                else -> {
                    selected?.copy(speed = speed)
                }
            }

        suspend fun submit(content: MessageContent): Boolean =
            send(content, target, later, messageId.takeIf { afterCompact })

        val content = contents[messageId] ?: message?.content
        val text = message?.text
        val turn = visit?.turn?.takeIf { it.id == messageId }
        val local = sender.localRetry(messageId)
        val history = message?.handoff ?: local?.handoff ?: content?.handoff
        if (continuing &&
            (history == null || turn?.isFromOtherChat == true)
        ) {
            return submit(MessageContent(CONTINUE))
        }
        return when {
            // Another model or more room is all that helps there.
            turn?.isFromOtherChat == true -> {
                true
            }

            content != null && history != null -> {
                val goOn =
                    continuing || content.isContinuation || local?.isContinuation == true ||
                        (retry && turn?.worked != false)
                val label = CONTINUE.takeIf { retry || goOn }
                submit(content.sideChatRetry(history, local?.words, label, goOn))
            }

            content != null -> {
                val request =
                    if (local?.words != null) {
                        content.sideChatRetry(null, local.words, label = null, continuing = false)
                    } else {
                        content.copy(draft = content.draft.takeIf { Decision.of(content) == null })
                    }
                submit(if (retry) request.continued(turn?.worked != false, CONTINUE) else request)
            }

            text != null -> {
                mutableEvents.send(DeskEvent.Returned(text, hadFiles = true, handoff = history))
                true
            }

            else -> {
                !isAsked
            }
        }
    }

    private suspend fun send(
        content: MessageContent,
        selected: SendOptions? = options(agent = null, joinsTurn = false),
        later: Trouble.UsageLimit? = null,
        afterCompact: String? = null,
    ): Boolean {
        val options = selected ?: return false
        if (later != null) return sender.plan(later, content, options)
        val place = if (sender.state.value.isPaused) SendPlace.First else SendPlace.Last
        return sender.send(content, options, place, isRetry = true, afterCompact = afterCompact) is SendResult.Saved
    }

    /** True once the workspace is on its way. */
    private suspend fun start(isRecovery: Boolean): Boolean {
        try {
            client.start(chat.workspace.workspaceId, isRecovery)
        } catch (failure: CloudFailure) {
            // The server did it, and said so in words that only a newer app understands.
            if (failure.reason != CloudFailure.Reason.Unreadable) return false
        }
        signs.askWorkspace()
        return withTimeoutOrNull(PATIENCE) {
            signs.workspace.first { it != null && !it.isAtRest && !it.machineFailed }
        } != null
    }

    /** True once the workspace runs and its link may open. */
    private suspend fun wake(): Boolean {
        if (!start(isRecovery = false)) return false
        val isAwake =
            withTimeoutOrNull(PATIENCE) {
                signs.workspace.first { it?.state?.known == WorkspaceState.Running }
                link.retry()
                link.state.first { it != LinkState.Asleep }
            }
        return isAwake != null
    }

    private suspend fun openSignIn(toolId: String): Boolean {
        val page =
            try {
                client.toolSignIn(chat.workspace.organizationId, toolId)
            } catch (_: CloudFailure) {
                return false
            }
        mutableEvents.send(DeskEvent.OpenPage(page))
        return true
    }

    private suspend fun forgetLostWork() {
        try {
            client.dismissLostWork(chat.workspace)
            signs.askWorkspace()
        } catch (_: CloudFailure) {
            // This phone doesn't show it any more, and another device says it once more.
        }
    }

    private suspend fun makeRoom(messageId: String): Boolean {
        val turn = visit?.turn ?: return false
        val agent = turn.agent ?: return false
        val selected = options(agent = null, joinsTurn = false)
        val message = visit?.message(messageId)?.let(::SentBefore)
        val chat = openChat()
        if (signs.workspace.value?.isAtRest == true && !wake()) return false
        when (compact(chat, link, agent.wireName, newId())) {
            Compaction.State.Failed -> {
                refusedCompact = messageId
                return true
            }

            Compaction.State.Done -> {
                refusedCompact = null
            }

            else -> {
                return false
            }
        }
        if (!turn.needsReply) return true
        val latest =
            chat.state.value.transcript
                ?.let(TurnRecord::latest)
        // Someone went on meanwhile.
        if (latest?.id != messageId) return true
        return sendAgain(messageId, message = message, selected = selected, afterCompact = true)
    }

    // What is sent from here

    private suspend fun send(followUp: FollowUp) {
        val agent = askers[followUp.askId]
        when (followUp) {
            is FollowUp.Message -> followUps.send(followUp, agent)
            is FollowUp.PlanReview -> followUps.send(followUp)
            is FollowUp.NewChat -> mutableEvents.send(DeskEvent.NewChat(followUp, options(agent, joinsTurn = false)))
        }
    }

    /**
     * What a message runs with that nobody writes in the composer. One that joins a turn has to fit it, or else it
     * waits until that is over.
     */
    private fun options(
        agent: AgentId?,
        joinsTurn: Boolean,
    ): SendOptions? {
        val waiting =
            sender.state.value.rows
                .map { it.message }
                .lastOrNull { Decision.of(it.content) == null }
        val options = if (joinsTurn) latest ?: composer() else composer() ?: waiting?.options ?: latest
        return if (agent == null || options?.agent == agent) options else SendOptions(agent)
    }

    private fun remember(sending: SendState) {
        val messages =
            sending.rows.map { it.message.id to it.message.content } + sending.outgoing.map { it.id to it.content }
        for ((id, content) in messages) {
            contents -= id
            contents[id] = content
        }
        while (contents.size > MOST_CONTENTS) contents -= contents.keys.first()
    }

    // The state

    private fun planResults(): Map<String, PlanResult> {
        val kept = putAway.state.value?.of(chat.chatId) ?: return emptyMap()
        val declined = kept.plans.filter { it.startsWith(Plan.MESSAGE) }
        return declined.associate { it.removePrefix(Plan.MESSAGE) to PlanResult(false) } + kept.results
    }

    private fun look() {
        if (!scope.coroutineContext.job.isActive) return
        val sending = sender.state.value
        val judged = visit?.judge(sending) ?: Judgement()
        val problem = judged.trouble
        resetAt.value = (problem as? Trouble.UsageLimit)?.until?.toEpochMilli()
        latest = visit?.options ?: latest
        agent.value = visit?.turn?.agent?.wireName ?: owner
            ?: options(null, joinsTurn = false)?.let { ServerValue.Known(it.agent).wireName }
        putAway.state.value?.let { visit?.asks?.decided(it.of(chat.chatId).pendingPlans) }
        val asks = shownAsks()
        val isCloudOff = signs.isCloudOff.value
        mutableState.value =
            DeskState(
                asks = asks,
                planResults = planResults(),
                send =
                    sending.copy(
                        rows =
                            sending.rows.filterNot { row ->
                                val decision = Decision.of(row.message.content)
                                decision != null && asks.cards.any(decision::matches)
                            },
                    ),
                trouble =
                    when {
                        isCloudOff -> {
                            Trouble.CloudIsOff
                        }

                        problem is Trouble.TooLong && problem.turnId == refusedCompact -> {
                            problem.copy(failed = true)
                        }

                        problem is Trouble.UsageLimit && problem.until != null &&
                            (problem.until > clock.instant() || sending.planned?.continueTurn == problem.turnId) -> {
                            problem.copy(
                                canPlan = sending.canPlan,
                                planned =
                                    sending.planned?.continueTurn == problem.turnId,
                            )
                        }

                        else -> {
                            problem
                        }
                    },
                reconnecting = judged.reconnecting,
                stopped = judged.stopped,
                isCloudOff = isCloudOff,
                doing = doing,
            )
    }

    private fun queuedPlans(asks: AsksState): Set<String> =
        sender.state.value.decisions
            .filter { queued -> (asks.waiting + asks.readOnly).any(queued.decision::matches) }
            .mapTo(HashSet()) { it.decision.askId }

    /** The queue knows best how far an answer is that went as a message. */
    private fun shownAsks(): AsksState {
        val asks = visit?.asks?.state?.value ?: return AsksState()
        val queued = sender.state.value.decisions
        val (mine, others) = asks.waiting.partition { it.mayAnswer }
        return asks.copy(
            readOnly = others,
            waiting =
                mine.map { row ->
                    val decision = queued.find { it.decision.matches(row) }
                    if (decision != null) row.copy(delivery = decision.delivery) else row
                },
        )
    }

    /** The access to its workspace ended. */
    internal fun end() {
        scope.cancel()
        mutableState.value = DeskState()
    }

    private companion object {
        /** What the Mac sends. */
        const val CONTINUE = "Continue"
        const val MOST_CONTENTS = 8
        val PATIENCE: Duration = 2.minutes
    }
}
