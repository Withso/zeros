package build.zeros.home

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import build.zeros.core.home.Connection
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The reads that the person asks for, one at a time. */
internal class Reading(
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
internal fun rememberReading(actions: HomeActions): Reading {
    val scope = rememberCoroutineScope()
    return remember(scope, actions) { Reading(scope, actions::refresh) }
}

/** Why there is nothing to show. */
@get:StringRes
internal val Connection.missed: Int
    get() = if (this == Connection.Offline) R.string.home_offline else R.string.home_missed
