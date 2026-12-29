package build.zeros.android.session.composer

import android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import android.os.SystemClock
import android.view.WindowInsets
import android.view.inputmethod.InputMethodInfo
import android.view.inputmethod.InputMethodManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.pressBack
import build.zeros.android.tellKeyboard
import build.zeros.android.useWholeScreen
import build.zeros.composer.Composer
import build.zeros.composer.field.ComposerField
import build.zeros.composer.rememberComposer
import build.zeros.design.ZerosTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** As the phone is. The one of GitHub with Android 17 has a real keyboard, and then that of Android has no height. */
@RunWith(AndroidJUnit4::class)
class ComposerRealKeyboardTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var desk: FakeDesk
    private lateinit var composer: Composer

    /** How often the person went back out of the chat. */
    private var left = 0

    /** Takes Back where Android's keyboard would: before all that the app says without a priority. */
    private var hasKeyboard by mutableStateOf(false)
    private var taken = 0

    @Before
    fun open() {
        rule.runOnUiThread {
            desk = FakeDesk(rule.activity)
            rule.activity.useWholeScreen()
            rule.activity.setContent {
                BackHandler { left++ }
                composer = rememberComposer(desk.composers, desk.chat, desk.link, desk.place, desk.session)
                val look by composer.look.collectAsState()
                ZerosTheme {
                    // After a key, Android gives the cursor that the field had to the first on the screen.
                    Box(Modifier.size(48.dp).focusable())
                    Box(Modifier.fillMaxSize(), Alignment.BottomCenter) {
                        ComposerField(look, composer.state, composer, composer.dictation)
                    }
                    if (hasKeyboard) BackHandler { taken++ }
                }
            }
        }
    }

    @After
    fun close(): Unit = rule.runOnUiThread { desk.close() }

    private val keyboards: List<InputMethodInfo>
        get() = rule.activity.getSystemService(InputMethodManager::class.java).enabledInputMethodList

    private fun waitFor(what: () -> Boolean) =
        rule.waitUntil(WAIT) {
            SystemClock.sleep(50)
            rule.waitForIdle()
            what()
        }

    @Test
    fun theFirstBackLeavesTheFieldAndTheSecondTheChat() {
        assumeTrue(keyboards.isNotEmpty())
        rule.onNodeWithText("Send follow up").performClick()
        waitFor {
            rule.runOnUiThread<Boolean> {
                rule.activity.window.decorView.rootWindowInsets
                    .isVisible(WindowInsets.Type.ime())
            }
        }
        // Its keys leave the person in the field.
        shell("input text hi")
        rule.waitUntil(WAIT) { rule.onAllNodesWithText("hi").fetchSemanticsNodes().isNotEmpty() }
        assertTrue(composer.state.isFocused)
        SystemClock.sleep(LATER)
        pressRealBack()
        waitFor { !composer.state.isFocused }
        assertEquals(0, left)
        pressRealBack()
        waitFor { left == 1 }
    }

    /** For a phone without any keyboard, such as the one of Robolectric. */
    @Test
    fun aKeyboardWithoutHeightNeverTakesBack() {
        assumeTrue(keyboards.isEmpty())
        rule.onNodeWithText("Send follow up").performClick()
        rule.tellKeyboard(isShown = true)
        hasKeyboard = true
        waitFor { composer.state.isFocused }
        rule.onNode(hasSetTextAction()).performTextInput("@")
        rule.pressBack()
        assertNull(composer.look.value.list)
        assertTrue(composer.state.isFocused)
        rule.pressBack()
        assertFalse(composer.state.isFocused)
        assertEquals(0, taken)
        assertEquals(0, left)
    }

    /** Android opens a keyboard in steps, and in between it can say that there is none. */
    @Test
    fun aKeyboardThatIsStillComingLeavesTheCursor() {
        assumeTrue(keyboards.isEmpty())
        rule.onNodeWithText("Send follow up").performClick()
        listOf(true, false, true).forEach { rule.tellKeyboard(it) }
        assertTrue(composer.state.isFocused)
    }

    /** After a quick "Done" in dictation, Android still takes the keyboard of before away. */
    @Test
    fun onlyALaterGoodbyeOfTheKeyboardTakesTheCursor() {
        assumeTrue(keyboards.isEmpty())
        rule.onNodeWithText("Send follow up").performClick()
        listOf(true, false).forEach { rule.tellKeyboard(it, HEIGHT) }
        assertTrue("the keyboard of before took the cursor", composer.state.isFocused)
        rule.tellKeyboard(isShown = true, HEIGHT)
        SystemClock.sleep(LATER)
        rule.mainClock.advanceTimeBy(LATER)
        assertTrue(composer.state.isFocused)
        rule.tellKeyboard(isShown = false)
        assertFalse(composer.state.isFocused)
    }

    @Test
    fun withoutAKeyboardTheFieldClosesAMomentLater() {
        assumeTrue(keyboards.isEmpty())
        rule.onNodeWithText("Send follow up").performClick()
        listOf(true, false).forEach { rule.tellKeyboard(it, HEIGHT) }
        rule.mainClock.advanceTimeBy(LATER)
        rule.waitForIdle()
        assertFalse(composer.state.isFocused)
    }

    /** Through Android, which asks the keyboard first. */
    private fun pressRealBack() = shell("input keyevent KEYCODE_BACK")

    private fun shell(command: String) {
        val phone = InstrumentationRegistry.getInstrumentation().getUiAutomation(FLAG_DONT_USE_ACCESSIBILITY)
        val answer = AutoCloseInputStream(phone.executeShellCommand(command))
        assertEquals("", answer.bufferedReader().use { it.readText() })
    }

    private companion object {
        const val WAIT = 20_000L
        const val LATER = 1_000L
        const val HEIGHT = 800
    }
}
