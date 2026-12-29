package build.zeros.core.asks

import build.zeros.core.chat.Message
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** A phone that shows one session over [link]. Time only goes by with [pass]. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class AskPhone(
    private val scope: TestScope,
    link: WorkspaceLink? = null,
    hiddenPlans: Set<String> = emptySet(),
    commands: MutableSet<String> = mutableSetOf(),
) {
    /** Isn't used when the phone has another one. */
    val link = FakeLink(scope.backgroundScope)

    val now: Instant get() = NOW.plusMillis(scope.testScheduler.currentTime)

    private val clock =
        object : Clock() {
            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this

            override fun instant(): Instant = now
        }

    private var given = 0
    val session =
        AskSession(
            CHAT,
            link ?: this.link,
            scope.backgroundScope,
            clock,
            hiddenPlans,
            viewerId = "me",
            commands = commands,
        ) {
            "id-${++given}"
        }
    val followUps = mutableListOf<FollowUp>()

    /** Words that the message field has again. */
    val returned = mutableListOf<String>()
    private val rows = mutableListOf<Message>()

    init {
        scope.backgroundScope.launch { session.followUps.collect { followUps += it } }
        scope.backgroundScope.launch { session.returned.collect { returned += it } }
        scope.runCurrent()
    }

    val state get() = session.state.value
    val waiting get() = state.waiting

    /** The card on the screen. */
    val front get() = waiting.first()
    val notice get() = state.notice
    val ids get() = waiting.map { it.ask.id }

    /** The link comes apart and opens again a second later. */
    suspend fun reconnects() {
        link.breaks()
        pass(1.seconds)
        link.opens()
    }

    /** By default long enough to hear all that waits. */
    fun pass(time: Duration = 5.seconds) {
        scope.advanceTimeBy(time)
        scope.runCurrent()
    }

    fun answer(
        answer: Answer,
        askId: String = front.ask.id,
    ) = act { session.answer(askId, answer) }

    fun retry(askId: String = front.ask.id) = act { session.retry(askId) }

    fun dismiss(noticeId: Long) = act { session.dismiss(noticeId) }

    fun undelivered(followUpId: String) = act { session.undelivered(followUpId) }

    private fun act(tap: () -> Unit) {
        tap()
        scope.runCurrent()
    }

    /** Writes a row of the transcript, or changes the one with this [id]. */
    fun writes(
        id: String,
        payload: String,
        kind: String = "tool",
    ) {
        val at = rows.indexOfFirst { it.id == id }
        val index = if (at >= 0) at else rows.size
        val row = message(id, payload, kind, index, now.toEpochMilli())
        if (at >= 0) rows[at] = row.copy(createdAt = rows[at].createdAt) else rows += row
        act { session.read(rows.toList()) }
    }

    fun says(
        id: String,
        text: String,
    ) = writes(id, """{"kind":"text","role":"user","text":"$text"}""", kind = "text")

    companion object {
        /** An answer has arrived, and its receipt is on the way. */
        val MOMENT = 60.milliseconds
    }
}

internal fun message(
    id: String,
    payload: String,
    kind: String = "tool",
    index: Int = 0,
    createdAt: Long = SENT,
) = Message(index, id, kind, payload, createdAt)
