package build.zeros.android.session.composer

import android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import android.os.SystemClock
import android.view.inputmethod.InputMethodManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import build.zeros.android.ScreenKeyboard
import build.zeros.android.pressBack
import build.zeros.android.useWholeScreen
import build.zeros.composer.Composer
import build.zeros.composer.field.ComposerField
import build.zeros.composer.rememberComposer
import build.zeros.design.ZerosTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The field and the keyboard of the phone. Robolectric and small emulators have none, so there only the cursor counts. */
@RunWith(AndroidJUnit4::class)
class ComposerKeyboardTest {
    @get:Rule(order = 0)
    val screenKeyboard = ScreenKeyboard()

    @get:Rule(order = 1)
    val rule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var desk: FakeDesk
    private lateinit var composer: Composer
    private val hasKeyboard by lazy {
        rule.activity
            .getSystemService(InputMethodManager::class.java)
            .enabledInputMethodList
            .isNotEmpty()
    }

    /** As the field knows it, which is a moment later than Android. */
    private var isKeyboardThere = false

    /** How often the person went back out of the chat. */
    private var left = 0

    /** The next activity shows the chat as soon as it is there, as in the app. */
    private val next =
        ActivityLifecycleCallback { activity, stage ->
            if (stage == Stage.CREATED) show(activity as ComponentActivity)
        }

    @Before
    fun open() {
        rule.runOnUiThread {
            desk = FakeDesk(rule.activity)
            show(rule.activity)
            ActivityLifecycleMonitorRegistry.getInstance().addLifecycleCallback(next)
        }
        rule.waitForIdle()
    }

    @After
    fun close(): Unit =
        rule.runOnUiThread {
            ActivityLifecycleMonitorRegistry.getInstance().removeLifecycleCallback(next)
            desk.close()
        }

    @OptIn(ExperimentalLayoutApi::class)
    private fun show(activity: ComponentActivity) {
        activity.useWholeScreen()
        activity.setContent {
            BackHandler { left++ }
            isKeyboardThere = WindowInsets.imeAnimationTarget.getBottom(LocalDensity.current) > 0
            val composer = rememberComposer(desk.composers, desk.chat, desk.link, desk.place, desk.session)
            this.composer = composer
            val look by composer.look.collectAsState()
            ZerosTheme {
                Box(Modifier.fillMaxSize(), Alignment.BottomCenter) {
                    ComposerField(look, composer.state, composer, composer.dictation)
                }
            }
        }
    }

    private fun turn() {
        val before = composer
        rule.activityRule.scenario.recreate()
        waitFor { composer !== before }
    }

    private fun waitForKeyboard(isThere: Boolean) {
        if (hasKeyboard) waitFor { rule.runOnUiThread<Boolean> { isKeyboardThere } == isThere }
        rule.waitForIdle()
    }

    /** Lets time go by for everything that isn't drawn, too. */
    private fun waitFor(what: () -> Boolean) =
        rule.waitUntil(WAIT) {
            SystemClock.sleep(50)
            rule.waitForIdle()
            what()
        }

    private fun write(text: String) {
        rule.onNodeWithText("Send follow up").performClick()
        waitFor { composer.state.isFocused }
        rule.onNode(hasSetTextAction()).performTextInput(text)
        rule.waitForIdle()
    }

    @Test
    fun aTurnedPhoneGoesOnWriting() {
        write("Match this")
        waitForKeyboard(true)
        turn()
        waitFor { composer.state.isFocused }
        waitForKeyboard(true)
        assertTrue("the cursor stays", composer.state.isFocused)
        rule.onNode(hasSetTextAction()).performTextInput(" layout")
        assertEquals("Match this layout", composer.state.words.words.text)
    }

    @Test
    fun aTurnedPhoneOpensNothingByItself() {
        write("Match this")
        rule.pressBack()
        waitForKeyboard(false)
        assertFalse(composer.state.isFocused)
        turn()
        assertFalse(composer.state.isFocused)
        waitForKeyboard(false)
    }

    /** Also when the keyboard is only on its way, or there is a real one. */
    @Test
    fun backLeavesTheFieldBeforeTheChat() {
        write("Match this")
        rule.pressBack()
        assertFalse(composer.state.isFocused)
        assertEquals(0, left)
        waitForKeyboard(false)
        rule.pressBack()
        assertEquals(1, left)
    }

    @Test
    fun theBackOfThePhoneClosesTheKeyboardBeforeTheChat() {
        assumeTrue(hasKeyboard)
        write("Match this")
        waitForKeyboard(true)
        // Nobody goes back in the moment the keyboard comes.
        SystemClock.sleep(LATER)
        pressRealBack()
        waitForKeyboard(false)
        waitFor { !composer.state.isFocused }
        assertEquals(0, left)
        pressRealBack()
        waitFor { left == 1 }
    }

    /** Through Android, which asks the keyboard first. */
    private fun pressRealBack() {
        val phone = InstrumentationRegistry.getInstrumentation().getUiAutomation(FLAG_DONT_USE_ACCESSIBILITY)
        val answer = AutoCloseInputStream(phone.executeShellCommand("input keyevent KEYCODE_BACK"))
        assertEquals("", answer.bufferedReader().use { it.readText() })
    }

    private companion object {
        const val WAIT = 20_000L
        const val LATER = 1_000L
    }
}
