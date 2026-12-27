package build.zeros.android.cloud

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.unit.dp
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

    /** Before [start]: false for the app as it is until messages may leave the phone. */
    var canSend = true

    /** The keyboard inset of the test phone when a field is in use. */
    var keyboard by mutableStateOf(0.dp)

    private val crashes = mutableListOf<Throwable>()
    private val dispatcher by lazy { StandardTestDispatcher(compose.mainClock.scheduler) }
    private val scope by lazy {
        CoroutineScope(SupervisorJob() + dispatcher + CoroutineExceptionHandler { _, crash -> crashes += crash })
    }
    private val phone by lazy { SamplePhone(cloud, scope, dispatcher, compose.activity, canSend) }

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

    fun start(
        restoration: StateRestorationTester? = null,
        browser: UriHandler? = null,
        fontScale: Float? = null,
    ) {
        compose.useAppWindow()
        phone.start()
        val screen: @Composable () -> Unit = {
            focus = LocalFocusManager.current
            CompositionLocalProvider(LocalUriHandler provides (browser ?: LocalUriHandler.current)) {
                ZerosTheme {
                    val content: @Composable () -> Unit = { phone.Screen(onLeave = { left++ }) }
                    // The inset override hosts another ComposeView with its own saved state registry.
                    when {
                        restoration != null -> {
                            content()
                        }

                        fontScale != null -> {
                            DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale), content)
                        }

                        else -> {
                            OnPhone(keyboard, content)
                        }
                    }
                }
            }
        }
        if (restoration == null) compose.setContent(screen) else restoration.setContent(screen)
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
