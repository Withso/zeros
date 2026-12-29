package build.zeros.session.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The reads that the person asks for, one at a time. */
internal class ChangesReading(
    private val scope: CoroutineScope,
    private val refresh: suspend () -> Unit,
) {
    /** Where the loader of the running one is. */
    enum class Place { List, Button }

    var place by mutableStateOf<Place?>(null)
        private set

    fun start(next: Place) {
        if (place != null) return
        place = next
        scope.launch {
            try {
                coroutineScope {
                    // Shorter, the loader would only flash.
                    launch { delay(LEAST) }
                    refresh()
                }
            } finally {
                place = null
            }
        }
    }

    private companion object {
        const val LEAST = 500L
    }
}

@Composable
internal fun rememberChangesReading(refresh: suspend () -> Unit): ChangesReading {
    val scope = rememberCoroutineScope()
    val current by rememberUpdatedState(refresh)
    return remember(scope) { ChangesReading(scope) { current() } }
}
