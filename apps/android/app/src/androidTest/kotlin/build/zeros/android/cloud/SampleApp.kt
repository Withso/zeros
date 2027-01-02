package build.zeros.android.cloud

import android.content.ContentResolver
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ProvidedValue
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.platform.WindowInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.ForcedSize
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import build.zeros.android.OnPhone
import build.zeros.android.SMALL_TEXT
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
    val cloud = SampleCloud { scope }

    /** Before [start]: false for the app as it is until messages may leave the phone. */
    var canSend = true
    var screenSize: DpSize? = null
    var secondWindow by mutableStateOf<SamplePhone?>(null)
    var resolver: ContentResolver? = null
    var fontScale by mutableStateOf(SMALL_TEXT)

    /** The keyboard inset of the test phone when a field is in use. */
    var keyboard by mutableStateOf(0.dp)

    private val crashes = mutableListOf<Throwable>()
    private val dispatcher by lazy { StandardTestDispatcher(compose.mainClock.scheduler) }
    var clock: java.time.Clock = java.time.Clock.systemUTC()
    var disk: AccountStore? = null
    var queue: SavedSends? = null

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
            store = store,
            sends = sampleQueue,
            clearFiles = generation == 0,
            disk = disk,
            savedQueue = queue ?: disk,
            clock = clock,
            resolver = resolver ?: compose.activity.contentResolver,
        )

    private var active = lazy { newPhone() }
    private val phone get() = active.value

    /** Restore the activity's saved pages with a new account scope, as after process death. */
    fun restorePhone(restoration: StateRestorationTester) {
        restart(restoration) {}
    }

    /** Only the server and the saved records survive an ended process. */
    fun resetPhone(
        restore: StateRestorationTester? = null,
        whileClosed: () -> Unit = {},
    ) {
        restart(restore, whileClosed)
    }

    private fun restart(
        restoration: StateRestorationTester?,
        whileClosed: () -> Unit,
    ) {
        compose.runOnIdle {
            scope.cancel()
            whileClosed()
            account = lazy { newScope() }
            active = lazy { newPhone() }
            if (restoration == null) generation++
            phone.start()
        }
        restoration?.emulateSavedInstanceStateRestore()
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

    fun openSecondWindow() {
        secondWindow = SamplePhone(cloud, scope, dispatcher, compose.activity).also { it.start() }
    }

    fun start(
        restoration: StateRestorationTester? = null,
        browser: UriHandler? = null,
        fontScale: Float? = null,
        vararg locals: ProvidedValue<*>,
    ) {
        compose.useAppWindow()
        phone.start()
        val screen: @Composable () -> Unit = {
            focus = LocalFocusManager.current
            CompositionLocalProvider(LocalUriHandler provides (browser ?: LocalUriHandler.current), *locals) {
                ZerosTheme {
                    val content: @Composable () -> Unit = {
                        val other = secondWindow
                        val behind = if (other == null) Modifier else Modifier.clearAndSetSemantics {}
                        Box(behind) { key(generation) { phone.Screen(onLeave = { left++ }) } }
                        other?.Screen()
                    }
                    // The inset override hosts another ComposeView with its own saved state registry.
                    when {
                        restoration != null -> {
                            content()
                        }

                        fontScale != null -> {
                            DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale), content)
                        }

                        else -> {
                            val size = screenSize
                            val onPhone: @Composable () -> Unit = {
                                OnPhone(keyboard, this@SampleApp.fontScale) {
                                    val window = if (size == null) LocalWindowInfo.current else windowOf(size)
                                    CompositionLocalProvider(LocalWindowInfo provides window, content)
                                }
                            }
                            if (size == null) {
                                onPhone()
                            } else {
                                DeviceConfigurationOverride(DeviceConfigurationOverride.ForcedSize(size), onPhone)
                            }
                        }
                    }
                }
            }
        }
        if (restoration == null) compose.setContent(screen) else restoration.setContent(screen)
    }

    /** A forced size says nothing about the window, and some parts of the app take a share of that. */
    @Composable
    private fun windowOf(size: DpSize): WindowInfo {
        val window = LocalWindowInfo.current
        val pixels = with(LocalDensity.current) { IntSize(size.width.roundToPx(), size.height.roundToPx()) }
        return remember(window, size, pixels) {
            object : WindowInfo by window {
                override val containerSize = pixels
                override val containerDpSize = size
            }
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
