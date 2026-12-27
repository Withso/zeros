package build.zeros.android.cloud

import android.content.ContentResolver
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.unit.dp
import build.zeros.android.OnPhone
import build.zeros.android.useAppWindow
import build.zeros.cloud.AccountStore
import build.zeros.core.send.SavedSends
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.rules.ExternalResource
import org.junit.runners.model.MultipleFailureException

/**
 * A [SamplePhone] for a test, which puts it around the Compose rule, `RuleChain.outerRule(compose).around(app)`, sets up
 * the [cloud] and calls [start].
 *
 * The core runs on the main thread in the time of the test's clock, so `mainClock.advanceTimeBy` ends its waits too.
 */
internal class SampleApp(
    private val compose: AndroidComposeTestRule<*, out ComponentActivity>,
) : ExternalResource() {
    val cloud = SampleCloud()

    /** Before [start]: false for the app as it is until messages may leave the phone. */
    var canSend = true

    private val crashes = mutableListOf<Throwable>()
    private val dispatcher by lazy { StandardTestDispatcher(compose.mainClock.scheduler) }
    var disk: AccountStore? = null
    var queue: SavedSends? = null
    var resolver: ContentResolver? = null

    private fun newScope() =
        CoroutineScope(SupervisorJob() + dispatcher + CoroutineExceptionHandler { _, crash -> crashes += crash })

    val store = SampleStore()
    private val sampleQueue = SampleSends(store)
    private var generation by mutableIntStateOf(0)
    private var account = lazy { newScope() }
    private val scope get() = account.value

    private fun newPhone() =
        SamplePhone(
            cloud,
            scope,
            dispatcher,
            compose.activity,
            canSend,
            store,
            sampleQueue,
            generation == 0,
            disk,
            queue ?: disk,
            resolver ?: compose.activity.contentResolver,
        )

    private var active = lazy { newPhone() }
    private val phone get() = active.value

    /** Only the server and the saved records survive an ended process. */
    fun resetPhone() {
        compose.runOnIdle {
            scope.cancel()
            account = lazy { newScope() }
            active = lazy { newPhone() }
            generation++
            phone.start()
        }
        compose.waitForIdle()
    }

    /** What the screens show, for a test of something that no screen shows yet. */
    val home get() = phone.home
    val drafts get() = phone.drafts
    val sends get() = phone.sends
    val fields get() = phone.fields

    private lateinit var focus: FocusManager

    /** As when the person puts the keyboard away. */
    fun closeKeyboard() {
        compose.runOnIdle { focus.clearFocus() }
        compose.waitForIdle()
    }

    /** What another app shares. */
    val share get() = phone.share

    /** How often the app was left for the one before it. */
    var left = 0
        private set

    var keyboard by mutableIntStateOf(0)
    var scale by mutableFloatStateOf(0.888f)

    fun start() {
        compose.useAppWindow()
        phone.start()
        compose.setContent {
            focus = LocalFocusManager.current
            key(generation) { ZerosTheme { OnPhone(keyboard.dp, scale) { phone.Screen(onLeave = { left++ }) } } }
        }
    }

    /** Waits until [condition] is true, and not any longer once the app asked for something that has no answer. */
    fun waitUntil(condition: () -> Boolean) {
        compose.waitUntil(LONGEST_WAIT) { hasFailed || condition() }
        check()
    }

    private val hasFailed get() = crashes.isNotEmpty() || cloud.unanswered.isNotEmpty()

    private fun check() {
        val missing = cloud.unanswered.map { AssertionError("SampleCloud has no answer to $it") }
        MultipleFailureException.assertEmpty(crashes + missing)
    }

    override fun after() {
        scope.cancel()
        check()
    }

    private companion object {
        /** In milliseconds. The clock of a test goes on with each frame, so on a slow emulator it is far behind. */
        const val LONGEST_WAIT = 60_000L
    }
}
