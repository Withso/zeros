package build.zeros.core.composer

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import java.time.Duration
import java.time.Instant

/** The last answer to one question. */
internal data class Answer<V>(
    /** Stays when a later try fails. */
    val value: V? = null,
    val at: Instant? = null,
    val hasFailed: Boolean = false,
)

/**
 * Answers by what was asked. One request runs at a time, and of those that wait only the newest follows it, so fast
 * typing never lines up requests nobody reads any more.
 */
internal class Answers<K : Any, V : Any>(
    private val scope: CoroutineScope,
    private val clock: Clock,
    /** How long an answer is good without asking again. */
    private val fresh: Duration,
    private val changed: (K) -> Unit,
    private val ask: suspend (K) -> V,
) {
    private val answers = LinkedHashMap<K, Answer<V>>()
    private var running: K? = null
    private var waiting: K? = null

    /** Goes up each time everything is forgotten, and as it was when the running request began. */
    private var epoch = 0
    private var began = 0

    operator fun get(key: K): Answer<V> = answers[key] ?: Answer()

    fun want(key: K) {
        if (running != null) {
            waiting = key.takeIf { it != running || began != epoch }
            return
        }
        val last = this[key]
        val isFresh = last.at != null && Duration.between(last.at, clock.instant()) < fresh
        if (isFresh && !last.hasFailed) return
        running = key
        began = epoch
        keep(key, last.copy(hasFailed = false))
        scope.launch {
            val value = answered(key)
            running = null
            if (began == epoch) {
                val failed = this@Answers[key].copy(hasFailed = true)
                keep(key, if (value == null) failed else Answer(value, clock.instant()))
                changed(key)
            }
            waiting?.let { next ->
                waiting = null
                want(next)
            }
        }
    }

    /** The answers were about something else. One that is on its way still comes, and then it isn't the last one. */
    fun forget() {
        waiting = null
        answers.clear()
        epoch++
    }

    /** Nobody reads the list any more, so what waits is not asked. */
    fun leave() {
        waiting = null
    }

    private suspend fun answered(key: K): V? =
        try {
            withTimeoutOrNull(PATIENCE) { ask(key) }
        } catch (_: Exception) {
            // An answer that is cancelled alone is only missing. When this scope ends, so does the request.
            currentCoroutineContext().ensureActive()
            null
        }

    private fun keep(
        key: K,
        answer: Answer<V>,
    ) {
        answers.remove(key)
        answers[key] = answer
        if (answers.size > MOST_ANSWERS) answers.remove(answers.keys.first())
    }

    private companion object {
        /** As long as the Mac waits. */
        const val PATIENCE = 10_000L
        const val MOST_ANSWERS = 64
    }
}
