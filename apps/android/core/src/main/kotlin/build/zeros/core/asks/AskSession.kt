package build.zeros.core.asks

import build.zeros.core.CloudFailure
import build.zeros.core.chat.Message
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.UUID
import kotlin.time.Duration.Companion.seconds

/** What the agent of one session waits for, and the answers. Everything runs on the one thread of [scope], until it ends. */
public class AskSession(
    private val chatId: String,
    /** The caller has it stay open for this session. Only then it tells what waited before. */
    private val link: WorkspaceLink,
    private val scope: CoroutineScope,
    private val clock: Clock,
    hiddenPlans: Set<String> = emptySet(),
    private val viewerId: String? = null,
    private val commands: MutableSet<String> = mutableSetOf(),
    newId: () -> String = { UUID.randomUUID().toString() },
) {
    /** One ask and how far its answer is. */
    internal class Entry(
        var ask: Ask,
        /** Null for one that the live link can't answer. */
        var route: Route?,
        val nativeRequestId: String? = null,
        val toolCallId: String? = null,
    ) {
        var delivery: Delivery = Delivery.Waiting
        var answer: Answer? = null

        /** What [answer] says on the wire. */
        var response: JsonObject? = null

        /** One that went out without a word back, so the server may have taken it. It takes no other after that. */
        var unsure: JsonObject? = null

        /** What was given out for [answer] when it can't go over the link. */
        var followUp: FollowUp? = null

        /** Its answer is on the way, and that decides how it ends. */
        val isBusy: Boolean get() = delivery is Delivery.Answering
        var isInFlight = false
        var automatic = false
        var actor: String? = null
        var reason: String? = null
        var won: Boolean? = null
        val replies = mutableSetOf<String>()

        /** It ended before a word about the answer came. */
        var isSettled = false
        var ending: Ending? = null
        var wasInFront = false

        /** The transcript had it at least once. */
        var isListed = false

        /** The turn of the transcript in which Claude stopped waiting for it. */
        var turn: String? = null
    }

    private val mutableState = MutableStateFlow(AsksState(hiddenPlans = hiddenPlans))
    public val state: StateFlow<AsksState> = mutableState.asStateFlow()

    /** The desk checks its current queue by follow-up id, even when a public ask id has been reused. */
    internal var queuedDecision: (String) -> Boolean = { false }

    internal var onAnswer: (Ask, Answer, String?) -> Unit = { _, _, _ -> }
    internal var onAccepted: (Ask, Answer) -> Unit = { _, _ -> }
    internal var onReturned: (Ask, Answer) -> Unit = { _, _ -> }

    /** Until the receipt comes, absence from the visible list is not a result. */
    internal val awaitingReceipt: Boolean get() = entries.values.any { it.isSettled }

    private val givenOut = Channel<FollowUp>(Channel.UNLIMITED)

    /** What the caller has to send, each once. */
    public val followUps: Flow<FollowUp> = givenOut.receiveAsFlow()

    private val givenBack = Channel<String>(Channel.UNLIMITED)

    /** Words of the person that counted for nothing, because what they answer was over. Never a secret. */
    public val returned: Flow<String> = givenBack.receiveAsFlow()

    private val build = FollowUps(newId)
    private val entries = LinkedHashMap<String, Entry>()
    private var decidedPlans = emptySet<String>()
    private var front: Entry? = null

    /** The last one that ended. An answer to it can still be on its way from the screen. */
    private var justOver: Entry? = null
    private var frontSince: Instant = Instant.EPOCH

    private var privateChat = false
    private var turnExecution: String? = null
    private var turnActor: String? = null

    // Parked plans have no execution of their own. They still belong to this chat.
    private val Entry.owner: String?
        get() =
            turnActor?.takeIf {
                turnExecution == null || ask.executionId == null || turnExecution == ask.executionId
            }

    private val Entry.mayAnswer: Boolean
        get() {
            if ((actor != null && actor != viewerId) || (owner != null && owner != viewerId)) return false
            if (!isLive) return allowed(null, transcript.turn)
            return allowed((actor ?: owner)?.takeIf { ask.id in heard }, null)
        }

    private val Entry.isMine: Boolean
        get() =
            viewerId != null && mayAnswer && ask.id in heard && link.state.value == LinkState.Open &&
                (actor == viewerId || owner == viewerId || privateChat)

    // A shared workspace needs the actor of a live request. Older workspaces allow answers without one.
    private val Entry.needsOwner: Boolean get() = answer.usesRule || !allowed(null, null)

    private val Answer?.usesRule: Boolean get() = (this as? Answer.Choose)?.choice?.rememberedHere == true

    private val Entry.shownAsk: Ask
        get() {
            val approval = ask as? Approval ?: return ask
            if (isMine || approval.chatCommand == null) return approval
            return approval.copy(choices = approval.choices.filterNot { it.rememberedHere }, chatCommand = null)
        }

    /** The files of a patch come with its step, and the question for it only names them. */
    private val changes = LinkedHashMap<String, List<FileChange>>()
    private val transcript = TranscriptAsks(chatId)
    private var active: AskFrame.Turn? = null
    internal val parkedTurn = MutableStateFlow<String?>(null)
    private var allowed: (actor: String?, parked: String?) -> Boolean = { _, _ -> true }

    internal fun restrict(
        privateChat: Boolean = false,
        check: (actor: String?, parked: String?) -> Boolean,
    ) {
        this.privateChat = privateChat
        allowed = check
        entries.values.toList().forEach(::answerRemembered)
        publish()
    }

    private var takesPlanReviews = true
    private var expiry: Job? = null
    private var notices = 0L

    private var ready: LinkFrame? = null

    /** What came since the link opened, so it waits for certain until its end is told. */
    private val heard = mutableSetOf<String>()

    /** Of the one before this, by ask. Whether it still waits for them is only known once the workspace has told all. */
    private val left = LinkedHashMap<String, Entry>()

    /** Runs while more may follow of what waited before the link opened. */
    private var listing: Job? = null

    /** The workspace began to tell it. */
    private var isLoaded = false

    /** Counts what the link brings, for an answer that has to wait for it. */
    private val news = MutableStateFlow(0L)

    init {
        scope.launch { link.frames.collect(::hear) }
        scope.launch {
            link.state.collect { state ->
                // No agent waits in a workspace that sleeps. A plan is kept in the transcript.
                if (state == LinkState.Asleep) dropLive(::end)
                if (state == LinkState.Refused) dropLive(::remove)
                if (state == LinkState.Asleep || state == LinkState.Refused) isComplete()
            }
        }
    }

    /** A stale transcript or replay must not reopen an accepted decision. */
    internal fun decided(ids: Set<String>) {
        if (ids == decidedPlans) return
        decidedPlans = ids
        if (entries.values.removeAll { it.ask is Plan && it.ask.id in ids }) publish()
    }

    /** Does nothing for an ask that is gone, that has an answer on its way, or that doesn't take [answer]. */
    public fun answer(
        askId: String,
        answer: Answer,
        expected: WaitingAsk? = state.value.waiting.find { it.ask.id == askId },
    ) {
        scope.launch {
            val current = entries[askId]
            // A request id can be reused before this coroutine runs. Only the old ask knows which words are private.
            if (current != null && (expected == null || !current.matches(expected.ask))) {
                if (expected != null) giveBack(expected.ask, answer)
                return@launch
            }
            val entry =
                current?.takeUnless {
                    !it.mayAnswer || it.isBusy || it.isSettled || !it.shownAsk.takes(answer)
                }
            if (entry == null) {
                val known = current ?: justOver?.takeIf { it.ask.id == askId }
                // The same answer twice is one that is on its way or was given back.
                val ask = expected?.ask ?: known?.ask
                if (ask != null && known?.answer != answer) giveBack(ask, answer)
                return@launch
            }
            val ask = entry.ask
            val route = entry.route
            // The words for a plan came from the message field, and stand nowhere else once another answer goes.
            val before = entry.answer.takeIf { ask is Plan && answer != Answer.ImplementInNewChat }
            if (before != null && ask.wordsIn(before) != ask.wordsIn(answer)) giveBack(ask, before)
            when {
                answer == Answer.ImplementInNewChat && ask is Plan -> {
                    givenOut.send(build.newChat(ask))
                }

                route != null -> {
                    if (entry.answer != answer) entry.replies.clear()
                    entry.automatic = false
                    entry.answer = answer
                    entry.response = route.response(ask, answer) ?: return@launch
                    send(entry)
                }

                ask is Plan -> {
                    val followUp = build.decision(ask, answer)
                    if (followUp == null) hide(ask.id) else giveOut(entry, answer, followUp)
                }
            }
        }
    }

    /** Sends the answer that didn't arrive once more, just as it was. */
    public fun retry(
        askId: String,
        expected: WaitingAsk? = state.value.waiting.find { it.ask.id == askId },
    ) {
        scope.launch {
            val entry =
                entries[askId]?.takeIf {
                    expected != null && it.matches(expected.ask) && it.delivery == expected.delivery &&
                        it.mayAnswer && (!it.answer.usesRule || it.isMine) &&
                        it.delivery is Delivery.NotDelivered && !it.isSettled
                }
                    ?: return@launch
            val answer = entry.answer ?: return@launch
            if (entry.ask is Approval && !entry.shownAsk.takes(answer)) return@launch
            val followUp = entry.followUp
            val ask = entry.ask
            when {
                entry.route != null -> send(entry)

                followUp != null -> giveOut(entry, answer, followUp)

                // Its agent stopped waiting while the answer was on the way.
                ask is Plan -> build.decision(ask, answer)?.let { giveOut(entry, answer, it) }
            }
        }
    }

    public fun dismiss(noticeId: Long) {
        scope.launch { mutableState.update { if (it.notice?.id == noticeId) it.copy(notice = null) else it } }
    }

    /** The caller couldn't send a [FollowUp]. The plan it decides can be answered again. */
    public fun undelivered(followUpId: String) {
        scope.launch { keepForRetry(followUpId) }
    }

    /** Called on the desk thread. If the card disappeared during the save, the caller must return the words. */
    internal fun keepForRetry(followUpId: String): Boolean {
        val entry = entries.values.find { it.followUp?.id == followUpId } ?: return false
        if (entry.isBusy) keepUndelivered(entry)
        return true
    }

    /**
     * This ends. The words of each answer that didn't arrive come in [returned], except for the asks in [queued], whose
     * answers wait in the queue. Questions, forms and pending permission choices go to
     * [takeOver]. An explicit decision always precedes any rule for that command.
     */
    internal fun leave(queued: Set<String>): List<Entry> {
        val undelivered =
            entries.values.filter {
                val isLost = it.delivery is Delivery.NotDelivered || (it.isBusy && it.followUp == null)
                isLost && it.ask.id !in queued
            }
        val (inCards, others) = undelivered.partition { it.ask is Question || it.ask is Form || it.ask is Approval }
        for (entry in others) entry.answer?.let { giveBack(entry.ask, it) }
        givenOut.close()
        givenBack.close()
        return left.values + inCards
    }

    /** Before anything else: the answers that [leave] gave. They can go once more if the agent still waits. */
    internal fun takeOver(undelivered: List<Entry>): Unit = undelivered.forEach { left[it.ask.id] = it }

    /** The newest messages of the session, whenever they change. Some asks are nowhere else. */
    public fun read(
        messages: List<Message>,
        opening: String? = null,
    ) {
        scope.launch {
            transcript.read(messages, opening)
            transcript.changes.forEach(::remember)
            list()
        }
    }

    // What the link brings

    private fun hear(frame: LinkFrame) {
        val said = AskFrame.of(frame, chatId, clock.instant()) { changes[it].orEmpty() } ?: return
        when (said) {
            is AskFrame.Asked -> {
                hear(said, frame.fields.words("actingUserId"))
            }

            is AskFrame.Settled -> {
                entries[said.askId]?.let { entry ->
                    val execution = frame.fields.words("executionId")
                    if (execution != null && entry.ask.executionId != execution) return
                    val result = frame.fields.child("result")
                    val reason = result?.text("reason")
                    entry.reason = reason
                    if (reason == "answered") {
                        entry.won = result.words("replyId")?.let { it in entry.replies }
                    }
                    if (entry.won == true) {
                        take(entry, confirmed = true)
                    } else {
                        settle(entry, Ending.fromResult(reason) ?: said.ending)
                    }
                }
            }

            is AskFrame.Turn -> {
                if (said.running || said.id == active?.id) {
                    val next = said.takeIf { it.running }
                    // An old request can still be here while its settlement is on the way.
                    if (active != null && active?.id != next?.id) heard.clear()
                    active = next
                    turnExecution = frame.fields.words("executionId")
                    turnActor = next?.actor
                    entries.values.toList().forEach(::answerRemembered)
                }
            }

            is AskFrame.Step -> {
                remember(said.toolCallId, said.changes)
                val entry = entries.values.find { it.isLive && it.toolCallId == said.toolCallId } ?: return
                entry.ending = said.ending ?: entry.ending
                if (said.isParked) park(entry)
            }

            is AskFrame.Ready -> {
                ready = frame
                turnExecution = null
                turnActor = null
                entries.values.forEach { it.actor = null }
                mutableState.update { it.copy(canCompact = null) }
                active = null
                takesPlanReviews = said.takesPlanReviews
                heard.clear()
                isLoaded = false
                waitForMore()
                list()
            }

            AskFrame.Loaded -> {
                active = null
                heard.clear()
                turnExecution = frame.fields.words("executionId")
                turnActor = frame.fields.words("actingUserId")
                entries.values.toList().forEach(::answerRemembered)
                mutableState.update { it.copy(canCompact = frame.fields.flag("canCompact")) }
                isLoaded = true
                if (listing != null) waitForMore()
            }
        }
        publish()
        news.value++
    }

    private fun hear(
        asked: AskFrame.Asked,
        actor: String?,
    ) {
        val id = asked.ask.id
        if (asked.ask is Plan && id in decidedPlans) return
        heard += id
        if (listing != null) waitForMore()
        // It was thought to be over.
        mutableState.update { if (it.notice?.askId == id) it.copy(notice = null) else it }
        val known = entries[id]
        if (known != null && known.matches(asked.ask)) {
            if (known.ask is Approval) known.ask = asked.ask
            // It still waits, so nothing that went out before has reached it.
            if (actor != null) known.actor = actor
            if (!known.isInFlight) known.unsure = null
            answerRemembered(known)
            return
        }
        // An unconfirmed answer belongs to the old execution. A queued follow-up already owns its words.
        if (known != null) recover(known)
        // A native request can also be reissued under a different public id.
        val native = asked.nativeRequestId
        if (native != null) {
            entries.values.removeAll {
                val replaced = it.ask.id != id && it.nativeRequestId == native && it.route?.type == asked.route?.type
                if (replaced) recover(it)
                replaced
            }
        }
        val entry = Entry(asked.ask, asked.route, native, asked.toolCallId)
        entry.actor = actor
        entries[id] = entry
        resume(entry)
        answerRemembered(entry)
    }

    /** A replay can arrive before the worker identifies the person who owns the turn. */
    private fun answerRemembered(entry: Entry) {
        if (entry.isSettled || !entry.isMine || entry.answer != null) return
        val approval = entry.ask as? Approval ?: return
        if (approval.chatCommand !in commands) return
        val choice = approval.choices.firstOrNull { it.rememberedHere } ?: return
        val answer = Answer.Choose(choice)
        entry.response = entry.route?.response(approval, answer) ?: return
        entry.answer = answer
        entry.automatic = true
        send(entry)
    }

    private fun recover(entry: Entry) {
        // A save in progress will either reach the queue or report its own failure to the desk.
        val handoff = entry.followUp
        if (handoff != null && (entry.isBusy || queuedDecision(handoff.id))) return
        entry.answer?.let { giveBack(entry.ask, it) }
    }

    // A replay may explain the same action or supply the files of a patch that weren't known yet.
    private fun Entry.matches(other: Ask): Boolean {
        val current = ask
        if (current !is Approval || other !is Approval) return current.isSameRequest(other)
        if (current.chatId != other.chatId || current.id != other.id || current.executionId != other.executionId ||
            current.agent != other.agent || current.isExplicit != other.isExplicit
        ) {
            return false
        }
        val next = other.action
        return when (val action = current.action) {
            is Approval.Action.Command -> {
                next is Approval.Action.Command && action == next.copy(reason = action.reason)
            }

            is Approval.Action.Changes -> {
                next is Approval.Action.Changes && action.opensFolder == next.opensFolder &&
                    (action.files.isEmpty() || next.files.isEmpty() || action.files == next.files)
            }

            is Approval.Action.Tool -> {
                next is Approval.Action.Tool && action == next.copy(about = action.about)
            }

            is Approval.Action.Network -> {
                next is Approval.Action.Network && action == next.copy(reason = action.reason)
            }

            is Approval.Action.OutsideWrite -> {
                next is Approval.Action.OutsideWrite && action == next.copy(reason = action.reason)
            }

            is Approval.Action.Other -> {
                next is Approval.Action.Other && action == next.copy(reason = action.reason)
            }
        }
    }

    private fun resume(entry: Entry) {
        val before = left[entry.ask.id]?.takeIf { it.matches(entry.ask) } ?: return
        left -= entry.ask.id
        entry.replies.addAll(before.replies)
        entry.automatic = before.automatic
        entry.answer = before.answer
        entry.response = before.response
        keepUndelivered(entry)
    }

    private fun remember(
        toolCallId: String,
        files: List<FileChange>,
    ) {
        if (files.isEmpty()) return
        changes.remove(toolCallId)
        changes[toolCallId] = files
        if (changes.size > MOST_CHANGES) changes.remove(changes.keys.first())
    }

    private fun settle(
        entry: Entry,
        ending: Ending?,
    ) {
        // It was parked, and the frame before said so.
        if (entry.route == null && entry.ask is Plan) return
        entry.ending = ending ?: entry.ending
        if (entry.isBusy) entry.isSettled = true else endOrTake(entry)
    }

    /** Claude stopped waiting for its plan, which waits on in the transcript. */
    private fun park(entry: Entry) {
        val plan = entry.ask as? Plan ?: return
        entry.ask = plan.copy(executionId = null, source = Plan.Source.Parked)
        entry.route = null
        entry.response = null
        entry.unsure = null
        entry.turn = transcript.turn
    }

    // What waits

    /** The workspace never says that this was all, and says nothing at all when no agent runs. */
    private fun waitForMore() {
        listing?.cancel()
        listing =
            scope.launch {
                delay(if (isLoaded) QUIET else LONGEST_LOAD)
                listing = null
                entries.values.filter { it.isLive && !it.isInFlight && it.ask.id !in heard }.forEach(::endOrConfirm)
                publish()
                isComplete()
            }
    }

    private fun isComplete() {
        val over = left.values.toList()
        left.clear()
        over.forEach(::end)
        mutableState.update { it.copy(isComplete = true) }
    }

    /** It doesn't wait any more. When an answer may have done that, the same one once more tells. */
    private fun endOrConfirm(entry: Entry) {
        // A missing replay cannot authorize even a duplicate receipt check on a shared workspace.
        if (!entry.needsOwner && entry.unsure != null && entry.unsure == entry.response) send(entry) else end(entry)
    }

    private fun dropLive(drop: (Entry) -> Unit) {
        entries.values.filter { it.isLive && !it.isInFlight }.forEach(drop)
        publish()
    }

    // What the transcript shows

    /** Takes over what waits only there. */
    private fun list() {
        val now = clock.instant()
        val hidden = state.value.hiddenPlans
        val listed =
            transcript.waiting
                .filter {
                    it.id !in hidden && it.id !in decidedPlans &&
                        (it !is OnlyOnMac || now < it.until)
                }.map(::possible)
        for (ask in listed) {
            val entry = entries.getOrPut(ask.id) { Entry(ask, route = null) }
            if (entry.route != null) park(entry)
            entry.ask = ask
            entry.isListed = true
        }
        val ids = listed.mapTo(HashSet()) { it.id }
        for (entry in entries.values.filter { !it.isLive && it.ask.id !in ids }) {
            // The transcript can be behind the link.
            val ending = transcript.endings[entry.toolCallId]
            if (!entry.isListed && ending == null && entry.turn == transcript.turn) continue
            entry.ending = ending
            if (entry.isBusy) remove(entry) else end(entry)
        }
        publish()
        expiry?.cancel()
        val next = listed.filterIsInstance<OnlyOnMac>().minOfOrNull { it.until } ?: return
        expiry =
            scope.launch {
                delay(Duration.between(now, next).toMillis())
                list()
            }
    }

    private fun possible(ask: Ask): Ask =
        if (ask is Plan && ask.source == Plan.Source.Parked) {
            ask.copy(canApprove = takesPlanReviews, canReject = takesPlanReviews)
        } else {
            ask
        }

    private fun hide(planId: String) {
        mutableState.update { it.copy(hiddenPlans = (it.hiddenPlans + planId).toList().takeLast(MOST_HIDDEN).toSet()) }
        list()
    }

    // Answers

    private suspend fun giveOut(
        entry: Entry,
        answer: Answer,
        followUp: FollowUp,
    ) {
        entry.answer = answer
        entry.followUp = followUp
        onAnswer(entry.ask, answer, followUp.id)
        entry.delivery = Delivery.Answering(answer)
        publish()
        givenOut.send(followUp)
    }

    private fun send(entry: Entry) {
        val answer = entry.answer ?: return
        onAnswer(entry.ask, answer, null)
        entry.delivery = Delivery.Answering(answer)
        publish()
        scope.launch {
            deliver(entry)
            publish()
        }
    }

    private suspend fun deliver(entry: Entry) {
        if (!entry.isCurrent) return
        if (entry.automatic && !entry.isMine) {
            entry.answer = null
            entry.response = null
            entry.delivery = Delivery.Waiting
            entry.automatic = false
            return
        }
        val response = entry.response ?: return keepUndelivered(entry)

        // Only a replay can confirm ownership after reconnect or rule out a different, earlier answer.
        fun needsReplay(): Boolean =
            (entry.needsOwner && !entry.isMine) || (entry.unsure != null && entry.unsure != response)

        if (needsReplay()) {
            withTimeoutOrNull(PATIENCE) {
                news.first { !entry.isCurrent || entry.isSettled || entry.route == null || !needsReplay() }
            }
        }
        if (!entry.isCurrent) return
        if (entry.isSettled) return end(entry)
        if (!entry.mayAnswer || needsReplay()) return keepUndelivered(entry)
        // A plan can be parked at any moment.
        val route = entry.route ?: return keepUndelivered(entry)
        val connection = if (entry.needsOwner) ready ?: return keepUndelivered(entry) else null
        entry.unsure = response
        entry.isInFlight = true
        val failure =
            try {
                val receipt =
                    link.reply(route.type, route.fields(response), currentConnection = connection) {
                        entry.replies += it
                    } as? JsonObject
                CloudFailure(CloudFailure.Reason.Refused).takeIf { receipt?.flag("accepted") == false }
            } catch (failure: CloudFailure) {
                failure
            } finally {
                entry.isInFlight = false
            }
        if (entry.isCurrent) conclude(entry, failure)
    }

    private fun conclude(
        entry: Entry,
        failure: CloudFailure?,
    ) {
        if (entry.won == false || entry.reason in CLOSED) return end(entry)
        if (failure?.reason == CloudFailure.Reason.Refused) entry.unsure = null
        // The answer was for an ask from before the link opened, and that is over.
        val isOver = failure?.code == EXPIRED && entry.ask.id !in heard
        when {
            failure == null -> {
                take(entry, confirmed = true)
            }

            entry.route == null -> {
                keepUndelivered(entry)
            }

            entry.isSettled -> {
                endOrTake(entry)
            }

            isOver || link.state.value == LinkState.Asleep -> {
                end(entry)
            }

            link.state.value == LinkState.Refused -> {
                remove(entry)
            }

            else -> {
                keepUndelivered(entry)
            }
        }
    }

    private fun keepUndelivered(entry: Entry) {
        entry.delivery = Delivery.NotDelivered(entry.answer ?: return)
        publish()
    }

    /** It ended. That was the answer from here if that one may have arrived and nothing speaks against it. */
    private fun endOrTake(entry: Entry) {
        if (entry.won == false || entry.reason in CLOSED) return end(entry)
        val isAnswered = entry.ending == null || entry.ending == Ending.Answered
        if (isAnswered && entry.unsure != null && entry.unsure == entry.response) take(entry) else end(entry)
    }

    /** The server has the answer. */
    private fun take(
        entry: Entry,
        confirmed: Boolean = false,
    ) {
        if (confirmed && entry.isMine && entry.answer.usesRule) {
            (entry.ask as? Approval)?.chatCommand?.let(commands::add)
        }
        entry.answer?.let { onAccepted(entry.ask, it) }
        remove(entry)
        val ask = entry.ask
        val answer = entry.answer ?: return
        val followUp =
            when {
                ask is Question && !ask.agentWaits && answer is Answer.Picks -> build.after(ask, answer)
                ask is Plan -> build.after(ask, answer)
                else -> null
            }
        if (followUp != null) givenOut.trySend(followUp)
    }

    /** It ended without an answer from here. */
    private fun end(entry: Entry) {
        remove(entry)
        val ending = entry.ending ?: transcript.endings[entry.toolCallId] ?: Ending.Unknown
        val isAnswered = ending == Ending.Answered
        // An answer that someone gave can be the one from here, whose receipt was lost.
        val mayHaveCounted = entry.won != false && isAnswered && entry.unsure != null && entry.unsure == entry.response
        if (!mayHaveCounted) recover(entry)
        val isSilent =
            when {
                !entry.wasInFront || entry.ask is OnlyOnMac -> true

                // One that nobody decided waits on in the transcript, or a message of the person took its place.
                entry.reason == "parked" -> true

                entry.won == false || entry.reason in CLOSED -> false

                entry.ask is Plan -> !isAnswered

                // Nobody knows whether that was the answer from here.
                else -> entry.unsure != null && entry.unsure == entry.response && ending in UNCLEAR
            }
        if (isSilent) return
        val kind =
            when {
                entry.reason == "rule" -> AskNotice.Kind.Rule
                isAnswered -> AskNotice.Kind.AnsweredElsewhere
                else -> AskNotice.Kind.TooLate
            }
        mutableState.update { it.copy(notice = AskNotice(++notices, entry.ask.id, kind, ending)) }
    }

    private fun giveBack(
        ask: Ask,
        answer: Answer,
    ) {
        onReturned(ask, answer)
        ask.wordsIn(answer)?.let(givenBack::trySend)
    }

    private fun remove(entry: Entry) {
        if (entry.isCurrent) entries.remove(entry.ask.id)
        justOver = entry
        publish()
    }

    private val Entry.isCurrent: Boolean get() = entries[ask.id] === this

    /** The link brought it, so it doesn't wait in the transcript. */
    private val Entry.isLive: Boolean get() = route != null || ask is Unknown

    private fun publish() {
        val unconfirmed =
            buildMap {
                for ((id, entry) in this@AskSession.entries) {
                    val answer =
                        when (val delivery = entry.delivery) {
                            is Delivery.Answering -> delivery.answer
                            is Delivery.NotDelivered -> delivery.answer
                            Delivery.Waiting -> continue
                        }
                    entry.ask.wordsIn(answer)?.let { put(id, it) }
                }
            }
        val (live, listed) =
            entries.values
                .filterNot {
                    it.isSettled || (it.automatic && it.isBusy)
                }.partition { it.isLive }
        parkedTurn.value = transcript.turn.takeIf { listed.isNotEmpty() }
        val shown = (live + listed).sortedByDescending { it.mayAnswer }
        val first = shown.firstOrNull()
        if (first !== front) {
            front = first
            frontSince = clock.instant()
            first?.wasInFront = true
        }
        val waiting =
            shown.map {
                WaitingAsk(
                    it.shownAsk,
                    it.delivery,
                    frontSince.takeIf { _ ->
                        it === first
                    },
                    it.mayAnswer,
                    planToolCallId = if (it.ask is Plan) it.toolCallId else null,
                )
            }
        mutableState.update { it.copy(waiting = waiting, unconfirmed = unconfirmed) }
    }

    private companion object {
        val CLOSED = setOf("expired", "stopped", "turn-ended", "rule")
        const val EXPIRED = "session-expired"
        const val MOST_CHANGES = 64
        const val MOST_HIDDEN = 128
        val UNCLEAR = setOf(Ending.Answered, Ending.Unknown)

        /** The open ones follow each other at once. */
        val QUIET = 2.seconds

        val LONGEST_LOAD = 10.seconds

        /** How long an answer waits to be sent, as long as the link itself waits to open. */
        val PATIENCE = 10.seconds
    }
}

/** Whether both show the same. The time that is left is counted anew each time one comes. */
internal fun Ask.isSameRequest(other: Ask): Boolean =
    when (this) {
        is Question -> other is Question && this == other.copy(skipsAt = skipsAt, stopsAt = stopsAt)
        is Form -> other is Form && this == other.copy(stopsAt = stopsAt)
        else -> this == other
    }
