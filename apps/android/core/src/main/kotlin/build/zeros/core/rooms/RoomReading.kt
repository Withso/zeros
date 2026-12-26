package build.zeros.core.rooms

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** When the list is read: as soon as something may have changed, but never twice for one reason. */
internal class RoomReading(
    private val scope: CoroutineScope,
    private val isShown: () -> Boolean,
    private val changed: () -> Unit,
    /** False when the server couldn't say now. */
    private val read: suspend () -> Boolean,
) {
    private var loading: Deferred<Boolean>? = null
    private var reading: Job? = null
    private var isRetrying = false
    private var isDueAgain = false
    private var resting: Job? = null
    private var calm: Job? = null

    val isLoading: Boolean get() = loading != null

    /** Everything that asks for it before the next read starts takes that one read. */
    fun soon(after: Duration = SHORTLY) {
        if (!isShown()) return
        if (reading?.isActive == true && !isRetrying) {
            isDueAgain = true
            return
        }
        // There is a new reason, so the next try doesn't wait for its turn.
        reading?.cancel()
        isRetrying = false
        reading =
            scope.launch {
                var wait = after
                do {
                    delay(wait)
                    isRetrying = false
                    isDueAgain = false
                    isRetrying = !fromNow()
                    wait = if (isRetrying) (wait * 2).coerceIn(FIRST_WAIT, LONGEST_WAIT) else SHORTLY
                } while ((isDueAgain || isRetrying) && isShown())
            }
    }

    /** For what only may have changed. An agent at work gives a reason for that every few seconds. */
    fun calmly() {
        if (calm?.isActive == true) return
        calm =
            scope.launch {
                while (resting?.isActive == true) resting?.join()
                soon()
            }
    }

    /** Reads it from now on: a read that runs already may have been answered before the change. */
    suspend fun fromNow(): Boolean {
        loading?.await()
        val running =
            loading ?: scope.async(start = CoroutineStart.LAZY) {
                try {
                    read()
                } finally {
                    loading = null
                    resting?.cancel()
                    resting = scope.launch { delay(REST) }
                    changed()
                }
            }
        loading = running
        changed()
        return running.await()
    }

    private companion object {
        val SHORTLY = 500.milliseconds
        val REST = 15.seconds
        val FIRST_WAIT = 2.seconds
        val LONGEST_WAIT = 60.seconds
    }
}
