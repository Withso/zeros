package build.zeros.android.cloud

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import build.zeros.android.OnPhone
import build.zeros.android.useAppWindow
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

    private val crashes = mutableListOf<Throwable>()
    private val dispatcher by lazy { StandardTestDispatcher(compose.mainClock.scheduler) }
    private val scope by lazy {
        CoroutineScope(SupervisorJob() + dispatcher + CoroutineExceptionHandler { _, crash -> crashes += crash })
    }
    private val phone by lazy { SamplePhone(cloud, scope, dispatcher) }

    /** What the screens show, for a test of something that no screen shows yet. */
    val home get() = phone.home

    fun start() {
        compose.useAppWindow()
        phone.start()
        compose.setContent {
            ZerosTheme { OnPhone { phone.Screen() } }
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
        /** In milliseconds, for the slowest emulator. */
        const val LONGEST_WAIT = 10_000L
    }
}
