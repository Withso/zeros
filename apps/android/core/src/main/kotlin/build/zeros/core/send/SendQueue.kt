package build.zeros.core.send

import build.zeros.core.send.QueuedMessage.State
import build.zeros.core.transcripts.Handoff
import kotlinx.serialization.Serializable
import java.time.Instant

/** A Stop that left this phone, until its answer is here. */
@Serializable
internal data class PendingStop(
    /** It ends everything that was sent up to here, and never reaches forward to a newer turn. */
    val epoch: Long,
    val turnId: String?,
    /** Older saved Stops and messages still on their way have no sequence. */
    val sequence: Long? = null,
    val accepted: Boolean = false,
    val messageId: String? = null,
)

/** Only needed when the optional retry text would put the request over the byte limit. */
@Serializable
internal data class LocalRetry(
    val id: String,
    val handoff: Handoff?,
    val words: String? = null,
    val isContinuation: Boolean = false,
) {
    override fun toString(): String = "LocalRetry"
}

/** Where a message goes in the queue. */
public enum class SendPlace {
    Last,

    /** Before all others, as the answer to a plan has to. */
    First,

    /** Into the turn that runs. The server makes it the next turn if that can't be. */
    ThisTurn,
}

/**
 * The messages of this phone in one session, in the order they go. One goes at a time, and the next one only when the
 * agent is done. What the server has stands at the front until its turn is over.
 */
@ConsistentCopyVisibility
public data class SendQueue internal constructor(
    public val messages: List<QueuedMessage> = emptyList(),
    /** Belongs to this session until its first turn begins, even when the queue becomes empty. */
    internal val handoff: Handoff? = null,
    internal val localRetry: LocalRetry? = null,
    /** After a Stop everything waits for the person. */
    public val isPaused: Boolean = false,
    /** An offline Resume after a restart still has to notice the next Stop. */
    internal val pausedCount: String? = null,
    internal val stop: PendingStop? = null,
    /** The turns that this phone stopped, the last ones. */
    public val stoppedTurns: List<String> = emptyList(),
    /** What comes after this is all that is worth asking about: the last message that was over, and the later ones. */
    internal val readFrom: Long = 0,
    /** Once a turn ends, its id still identifies this phone as the writer. */
    internal val finishedIds: Set<String> = emptySet(),
    internal val sentNames: Map<String, SentNames> = emptyMap(),
    internal val finishedSpeeds: Map<String, PromptSpeed> = emptyMap(),
    internal val lastAcceptedSpeed: PromptSpeed? = null,
    internal val acceptedAt: Long? = null,
    /** Whether the person said "go on" since someone stopped the session. Null once something runs again. */
    internal val goesOn: Boolean? = null,
    /** The message that the person is changing. Neither it nor what comes after it goes. */
    internal val editing: String? = null,
    /** What is saved here and can't be read by this version. */
    internal val unreadable: Set<String> = emptySet(),
) {
    /** The worker can echo the message before the receipt reaches the phone. */
    internal val sentIds: Set<String>
        get() = if (messages.isEmpty()) finishedIds else finishedIds + messages.filterNot { it.isHere }.map { it.id }

    internal val sentSpeeds: Map<String, PromptSpeed>
        get() {
            val active = messages.filter { !it.isHere && it.planReview == null && it.options.speed != null }
            if (active.isEmpty()) return finishedSpeeds
            return finishedSpeeds + active.associate { it.id to checkNotNull(it.options.speed) }
        }

    internal val delivered: List<QueuedMessage> get() = messages.filter { it.state == State.Delivered }

    internal val unsure: QueuedMessage? get() = messages.find { it.state == State.Unsure }

    internal val slipped: QueuedMessage? get() = messages.find { it.hasSlipped }

    internal val planned: QueuedMessage? get() = messages.find { it.isPlanned }

    internal fun unplanned(): SendQueue = planned?.let { without(it.id) } ?: this

    /** What a person counts as waiting. */
    internal val waiting: List<QueuedMessage> get() = messages.filter { it.state != State.Delivered && !it.isPlanned }

    internal val isFull: Boolean get() = waiting.size >= LIMIT

    internal operator fun get(id: String): QueuedMessage? = messages.find { it.id == id }

    /** What can go now. */
    internal fun next(isBusy: Boolean): QueuedMessage? {
        if (stop != null) return null
        if (handoff != null && delivered.isNotEmpty()) return null
        val ready = messages.filter { it.state == State.Waiting && !it.isPlanned && it.id != editing }
        // It also ends what runs, and nothing may go before it that it would take out of the session again.
        ready.find { it.mustReplace && !isPaused }?.let { return it }
        ready.find { it.joinsTurn }?.let { return it }
        if (isBusy || messages.any { !it.isHere }) return null
        ready.find { it.isFirst || (it.planReview != null && !isPaused) }?.let { return it }
        return if (isPaused) null else messages.firstOrNull()?.takeIf { it in ready }
    }

    /** Whether [message] still stands here as it was, and nobody is changing it. */
    internal fun isUntouched(message: QueuedMessage): Boolean = get(message.id) == message && editing != message.id

    internal fun with(
        message: QueuedMessage,
        place: SendPlace,
        stopped: Boolean = false,
    ): SendQueue {
        if (get(message.id) != null) return this
        if (planned != null) return unplanned().with(message, place, stopped)
        if (message.replaces != null) return with(message, firstPlace).resumed()
        // A retry belongs to its own turn, even when another message goes first.
        val pending = message.content.handoff?.takeUnless { message.isRetry }
        val placed =
            message.copy(
                isFirst = place == SendPlace.First,
                joinsTurn = place == SendPlace.ThisTurn,
                content = if (message.isRetry) message.content else message.content.copy(handoff = null),
            )
        val queue =
            copy(
                messages = messages + placed,
                handoff = handoff ?: pending?.copy(choice = message.options.choice),
            )
        // A new message means "go on". An answer says nothing about what else waits.
        return when {
            stopped -> queue.copy(isPaused = true)
            place == SendPlace.Last -> queue.resumed()
            else -> queue
        }
    }

    internal fun sending(
        id: String,
        body: String,
    ): SendQueue =
        changed(id) {
            // An earlier try can still arrive.
            val after = if (it.body == null) readFrom else minOf(it.after, readFrom)
            it.copy(state = State.Sending, body = body, after = after, problem = null)
        }

    /** The server doesn't have [message] after all, so it is again what it was before it left. */
    internal fun notNow(message: QueuedMessage): SendQueue = changed(message.id) { message }

    internal fun unsure(id: String): SendQueue = changed(id) { it.copy(state = State.Unsure) }

    /** The server doesn't have [message], and the person has to say how it goes on. */
    internal fun notSent(
        message: QueuedMessage,
        posted: Posted.Refused,
    ): SendQueue =
        changed(message.id) {
            val problem =
                if (posted.problem == SendProblem.FastUnavailable && message.options.speed != PromptSpeed.Fast) {
                    SendProblem.Refused
                } else {
                    posted.problem
                }
            message.failed(problem).copy(agent = posted.agent)
        }

    /** Sending, uncertain and delivered messages still belong to the server's receipt check. */
    internal fun afterDeletion(): SendQueue {
        // The private history of a side chat belongs to one first message, and may already have gone.
        val first = messages.firstOrNull()?.takeIf { handoff != null && messages.all { it.isHere } }
        return copy(
            handoff = handoff.takeIf { first == null },
            messages =
                messages.map {
                    when {
                        !it.isHere -> {
                            it
                        }

                        it === first -> {
                            it
                                .copy(
                                    content = it.content.copy(handoff = handoff),
                                ).failed(SendProblem.SessionDeleted)
                        }

                        else -> {
                            it.failed(SendProblem.SessionDeleted)
                        }
                    }
                },
        )
    }

    /** The server has it. It goes before everything that it doesn't have. */
    internal fun delivered(
        id: String,
        receipt: PromptReceipt,
        at: Long,
    ): SendQueue {
        val message = get(id) ?: return this
        val delivered =
            message.copy(
                state = State.Delivered,
                receipt = receipt,
                deliveredAt = at,
                problem = null,
                agent = null,
                notBefore = null,
                continueTurn = null,
            )
        val (before, after) = (messages - message).partition { it.state == State.Delivered }
        // A plan answer carries no speed and doesn't change the chat's choice.
        val queue =
            copy(
                messages = before + delivered + after,
                lastAcceptedSpeed = if (message.planReview == null) message.options.speed else lastAcceptedSpeed,
                acceptedAt =
                    if (message.planReview != null) {
                        acceptedAt
                    } else {
                        receipt.acceptedAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: at
                    },
            )
        return if (message.isStopped && !delivered.hasSlipped) queue.withStoppedTurns(listOf(id)) else queue
    }

    /** It goes again, with the same request if there was one. [isAlone] leaves the others paused. */
    internal fun retried(
        id: String,
        isAlone: Boolean,
    ): SendQueue =
        changed(id) {
            if (it.state != State.NotSent) return@changed it
            it.copy(state = State.Waiting, problem = null, agent = null, isFirst = isAlone)
        }

    internal fun edited(
        id: String,
        content: MessageContent,
        options: SendOptions,
    ): SendQueue =
        changed(id) {
            if (!it.isHere) return@changed it
            it.copy(
                content = content,
                options = options,
                continueTurn = null,
                state = State.Waiting,
                problem = null,
                agent = null,
                body = null,
                frozenCut = null,
                hasEarlierVersion = it.hasEarlierVersion || it.body != null,
                earlierIds = emptyList(),
            )
        }.copy(editing = null, handoff = handoff?.copy(choice = options.choice))

    internal fun prepared(
        id: String,
        content: MessageContent,
    ): SendQueue =
        changed(id) {
            it.copy(content = content.copy(waitsForFiles = false, expectedRevision = it.content.expectedRevision))
        }

    /** From now on the session may go on from an earlier message, which ends all that the server has. */
    internal fun cut(begun: Collection<String>): SendQueue =
        begun(begun).let { queue ->
            queue.copy(messages = queue.messages.map { if (it.state == State.Delivered) it.copy(isCut = true) else it })
        }

    internal fun opened(id: String): SendQueue = changed(id) { it.copy(reopen = false) }

    internal fun freeze(message: QueuedMessage): SendQueue = changed(message.id) { message }

    /** What [id] is said instead of has left the session, which waits for these words now, unless someone stopped it. */
    internal fun replaced(id: String): SendQueue =
        changed(id) { it.copy(hasReplaced = true, isFirst = !isPaused) }.afterEdit()

    /** Cutting history and taking back a prompt both advance the chat epoch. Keep the workspace comparison. */
    internal fun afterEdit(count: String? = null): SendQueue =
        copy(
            messages =
                messages.map {
                    if (it.state == State.Waiting && it.body == null && it.stopCount != null) {
                        it.copy(stopCount = count, refreshWake = count == null)
                    } else {
                        it
                    }
                },
        )

    /** Another ID, because the server ended this one, or has something else under it. */
    internal fun renamed(
        id: String,
        newId: String,
        problem: SendProblem?,
    ): SendQueue =
        changed(id) {
            val again =
                it.copy(
                    id = newId,
                    state = State.Waiting,
                    notBefore = null,
                    continueTurn = null,
                    problem = null,
                    joinsTurn = false,
                    isFirst = false,
                    body = null,
                    hasEarlierVersion = false,
                    receipt = null,
                    deliveredAt = null,
                    hasBegun = false,
                    stoppedThrough = null,
                    isCut = false,
                    // What it said before doesn't stand for it.
                    earlierIds = if (problem == SendProblem.EarlierVersionArrived) emptyList() else it.earlierIds + id,
                )
            if (problem == null) again else again.failed(problem)
        }.copy(isPaused = isPaused || goesOn == false)

    internal fun finished(id: String): SendQueue {
        val speed = get(id)?.takeIf { it.planReview == null }?.options?.speed
        return without(id).copy(
            finishedIds = finishedIds + id,
            sentNames = sentNames.keeping(id, get(id)?.content?.sentNames),
            finishedSpeeds = if (speed == null) finishedSpeeds else finishedSpeeds + (id to speed),
        )
    }

    internal fun without(id: String): SendQueue =
        copy(messages = messages.filter { it.id != id }, editing = editing.takeIf { it != id })

    /** Only what the server has, or may have. */
    internal fun cleared(): SendQueue =
        copy(messages = messages.filterNot { it.isHere }, isPaused = false, editing = null, handoff = null)

    /** Without those of [ids] that wait here. */
    internal fun without(ids: Set<String>): SendQueue {
        val rest = messages.filterNot { it.isHere && it.id in ids }
        return if (rest.size == messages.size) this else copy(messages = rest, isPaused = isPaused && rest.any())
    }

    /** Back after what stood [before] it. A Stop since then was for it as well. */
    internal fun with(
        message: QueuedMessage,
        before: Set<String>,
    ): SendQueue {
        val index = messages.indexOfLast { it.id in before || it.earlierIds.any(before::contains) } + 1
        return with(message, index).copy(isPaused = isPaused || goesOn == false)
    }

    /** Never before what the server has. */
    private fun with(
        message: QueuedMessage,
        index: Int,
    ): SendQueue {
        if (get(message.id) != null) return this
        val place = index.coerceIn(firstPlace, messages.size)
        return copy(messages = messages.take(place) + message.plain + messages.drop(place))
    }

    /** Before [other], or to the end. */
    internal fun moved(
        id: String,
        other: String?,
    ): SendQueue {
        val message = get(id)?.takeIf { it.isHere } ?: return this
        if (other == id) return this
        val rest = copy(messages = messages - message)
        val index = rest.messages.indexOfFirst { it.id == other }.takeIf { it >= 0 } ?: rest.messages.size
        return rest.with(message, index)
    }

    private val firstPlace: Int get() = messages.indexOfLast { !it.isHere } + 1

    /** Before everything else, and into the turn that runs if [isTurn] says there is one. */
    internal fun sentNow(
        id: String,
        isTurn: Boolean,
    ): SendQueue {
        if (get(id)?.state != State.Waiting) return this
        return changed(id) {
            // The answer to a plan is always a turn of its own.
            val joins = isTurn && it.planReview == null && !it.mustReplace
            it.copy(joinsTurn = joins, isFirst = !joins)
        }.resumed()
    }

    /** The person says "go on", also while a Stop is on its way. */
    internal fun resumed(): SendQueue =
        copy(
            isPaused = false,
            goesOn = goesOn?.let { true },
            messages = if (isPaused) messages.map { it.forResume() } else messages,
        )

    /** Only a new decision may replace the comparison saved with a tap. */
    private fun QueuedMessage.forResume(): QueuedMessage {
        if (!isHere || body != null) return this
        val read = stopCount != null || lastStop != null || refreshWake
        return copy(
            stopCount = null,
            lastStop = null,
            hasWoken = false,
            refreshWake = read,
            observedThrough = null,
            observedTurn = null,
            observedStopped = false,
            reopen = false,
        )
    }

    internal fun checked(
        count: String?,
        last: String?,
        acknowledged: String? = null,
    ): SendQueue =
        copy(
            messages =
                messages.map {
                    if (it.state != State.Waiting || it.stopCount != null || it.body != null) {
                        it
                    } else {
                        it.copy(
                            stopCount = count,
                            lastStop = it.lastStop ?: last,
                            refreshWake = false,
                            observedTurn = acknowledged ?: it.observedTurn,
                            observedStopped = acknowledged != null || it.observedStopped,
                        )
                    }
                },
        )

    internal fun withWake(woken: Boolean): SendQueue = copy(messages = messages.map { it.copy(hasWoken = woken) })

    internal fun checkedAfterStart(
        id: String,
        count: String?,
        last: String?,
    ): SendQueue =
        changed(id) { it.copy(stopCount = count, lastStop = last ?: "none", hasWoken = true, refreshWake = false) }

    /** Someone stops the session, so what waits needs the person. */
    internal fun held(): SendQueue =
        copy(
            isPaused = waiting.any(),
            goesOn = false,
            messages = messages.filterNot { it.isPlanned }.map { if (it.isHere) it.plain else it },
        )

    /** The person closed the session. That isn't a Stop, but "go on" doesn't count any more. */
    internal fun shut(): SendQueue = held().copy(goesOn = goesOn?.let { false })

    /** The same for what came back to wait since then, unless the person said "go on". */
    internal fun paused(): SendQueue {
        if (goesOn == null) return held()
        return copy(
            isPaused = waiting.any() && !goesOn,
            // The turn that one sent since then was for is over.
            messages =
                messages.map { if (it.isHere && it.joinsTurn) it.copy(joinsTurn = false, isFirst = true) else it },
        )
    }

    internal fun stopping(stop: PendingStop): SendQueue = copy(stop = stop)

    /** The Stop took. */
    internal fun stopped(beforeArrival: Boolean = false): SendQueue {
        val stop = stop ?: return this
        val mine = delivered.filter { (it.receipt?.epoch ?: 0) <= stop.epoch }.map { it.id }
        val paused = paused()
        return paused
            .copy(
                stop = null,
                messages =
                    paused.messages.map {
                        // One without an answer was on its way when the person tapped Stop.
                        val isMeant = it.id in mine || it.state == State.Sending || it.state == State.Unsure
                        // A targeted request needs the receipt first, even in the same epoch.
                        val through = if (beforeArrival) stop.epoch - 1 else stop.epoch
                        if (isMeant) it.copy(stoppedThrough = through) else it
                    },
            ).withStoppedTurns(mine + listOfNotNull(stop.turnId))
    }

    /** The Stop never arrived, and isn't sent again: by now a newer turn may run. */
    internal fun notStopped(): SendQueue = paused().copy(stop = null)

    /** One that had got past its Stop was stopped after all. */
    internal fun caught(id: String): SendQueue =
        changed(id) { it.copy(stoppedThrough = it.receipt?.epoch) }.withStoppedTurns(listOf(id))

    /** One that had got past its Stop runs. */
    internal fun letGo(id: String): SendQueue = changed(id) { it.copy(stoppedThrough = null) }

    private fun withStoppedTurns(ids: List<String>) =
        copy(stoppedTurns = (stoppedTurns + ids).distinct().takeLast(LIMIT))

    internal fun begun(ids: Collection<String>): SendQueue =
        copy(
            handoff = handoff.takeUnless { delivered.any { it.id in ids } },
            messages =
                messages.map { if (it.state == State.Delivered && it.id in ids) it.copy(hasBegun = true) else it },
        )

    /** What the session shows by now isn't sent once more, whatever it was called here. */
    internal fun inChat(ids: Set<String>): SendQueue {
        val ran = messages.filter { it.isHere && it.earlierIds.any(ids::contains) }
        return ran.fold(begun(ids)) { queue, message -> queue.without(message.id) }
    }

    internal fun read(from: Long): SendQueue = copy(readFrom = maxOf(readFrom, from))

    /** The app was closed while a message was on its way, or while one was being changed. */
    internal fun restored(
        editedId: String? = null,
        chatId: String? = null,
    ): SendQueue {
        val restored =
            copy(
                messages =
                    messages.map {
                        when {
                            it.state == State.Sending -> {
                                it.copy(state = State.Unsure)
                            }

                            // Upgrade only timers that have never left the phone.
                            it.isPlanned && chatId != null && it.body == null -> {
                                it.copy(id = continuationId(chatId, checkNotNull(it.continueTurn)))
                            }

                            it.state == State.Waiting && it.notBefore != null && !it.isPlanned -> {
                                it
                                    .failed(
                                        SendProblem.NotDelivered,
                                    ).copy(notBefore = null)
                            }

                            else -> {
                                it
                            }
                        }
                    },
                editing = editedId?.takeIf { get(it)?.isHere == true },
            )
        // What the person wanted to say differently doesn't go by itself.
        return if (editing == null && restored.editing == null) restored else restored.held()
    }

    private fun QueuedMessage.failed(problem: SendProblem) =
        copy(
            state = State.NotSent,
            notBefore = null,
            continueTurn = null,
            problem = problem,
            joinsTurn = false,
            isFirst = false,
            stoppedThrough = null,
        )

    private fun changed(
        id: String,
        change: (QueuedMessage) -> QueuedMessage,
    ): SendQueue = copy(messages = messages.map { if (it.id == id) change(it) else it })

    public companion object {
        /** The most messages that can wait. */
        public const val LIMIT: Int = 20
    }
}
