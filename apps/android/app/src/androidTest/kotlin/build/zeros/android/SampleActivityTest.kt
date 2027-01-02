package build.zeros.android

import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.height
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** What Android asks of the activity itself, in the sample, which answers as [MainActivity] does. */
@RunWith(AndroidJUnit4::class)
class SampleActivityTest {
    private val compose = createAndroidComposeRule<SampleActivity>()

    /** Each test has a sample of its own. */
    @get:Rule
    val rules: TestRule = RuleChain.outerRule(StartOver()).around(compose)

    private fun waitFor(what: SemanticsMatcher) =
        compose.waitUntil(WAIT) {
            SystemClock.sleep(50)
            compose.waitForIdle()
            compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty()
        }

    /** Whoever closes what was shared stands in the app that shared it. Robolectric has only this one. */
    private fun comeBackFromTheOtherApp() {
        if (Build.FINGERPRINT == "robolectric") return
        val activity = compose.activity
        compose.waitUntil(WAIT) { !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) }
        val intent = Intent(activity, SampleActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        InstrumentationRegistry.getInstrumentation().targetContext.startActivity(intent)
        compose.waitUntil(WAIT) { activity.lifecycle.currentState == Lifecycle.State.RESUMED }
    }

    private fun keys(): List<KeyboardShortcutGroup> {
        val groups = mutableListOf<KeyboardShortcutGroup>()
        compose.runOnUiThread { compose.activity.onProvideKeyboardShortcuts(groups, null, 0) }
        return groups.filter { it.label == "Message" }
    }

    @Test
    fun sendFromHomeStartsAnAgentInANewWorkspace() {
        assertTrue(BuildConfig.NEW_SESSION)
        waitFor(hasText(WORKSPACE))
        val hint = "Plan, ask, build…"
        compose.onNodeWithText(hint).assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "sample-home")
        compose.onNodeWithText(hint).performClick()
        waitFor(hasSetTextAction())
        compose.onNodeWithText("New session").assertIsDisplayed()
        val words = "Shorten the empty state on Home to one line"
        compose.onNode(hasSetTextAction()).performTextInput(words)
        val send = hasContentDescription("Send") and isEnabled()
        waitFor(send)
        Screenshots.save(compose.pictureWithDialogs(), "sample-new-session")
        compose.onNode(send).performClick()

        val creating = hasText("Creating the workspace…", substring = true)
        waitFor(creating or hasText("Thinking"))
        if (compose.onNode(creating).isDisplayed()) {
            Screenshots.save(compose.pictureWithDialogs(), "sample-creating")
        }
        waitFor(hasText("Thinking"))
        waitFor(hasText(words) and !hasSetTextAction())
        waitFor(hasContentDescription("Stop the agent") and isEnabled())
        compose.onNodeWithText("Thinking").assertIsDisplayed()
        compose.onNodeWithContentDescription("Stop the agent").assertIsDisplayed()
        compose.onNode(creating).assertDoesNotExist()
        compose.onNodeWithText("New workspace").assertDoesNotExist()
        compose.onNodeWithText("Loader on both phones", substring = true).assertDoesNotExist()
        compose.onAllNodes(hasText(words)).assertCountEquals(1)
        compose.onNode(hasText(words) and !hasSetTextAction()).assertIsDisplayed()

        val title = "Shorten the empty state on Home"
        compose.onNodeWithText(title).performClick()
        waitFor(hasText(title) and isSelected())
        compose.pressBack()
        compose.onNode(hasText(title) and hasText("zeros")).assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "sample-agent-working")

        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Rename").performClick()
        compose.onNodeWithContentDescription("Name").performTextReplacement("Home copy")
        compose.onNodeWithText("Save").performClick()
        waitFor(hasText(title) and hasText("zeros · Home copy"))
    }

    @Test
    fun theKeysOfTheFieldAreInAndroidsListAsLongAsItIsThere() {
        waitFor(hasText(WORKSPACE))
        assertEquals("nobody writes here", 0, keys().size)
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasSetTextAction())
        val keys = keys().single().items.associate { "${it.label}" to (it.keycode to it.modifiers) }
        assertEquals(KeyEvent.KEYCODE_ENTER to 0, keys["Send"])
        assertEquals(KeyEvent.KEYCODE_ENTER to KeyEvent.META_SHIFT_ON, keys["New line"])
        assertTrue(keys.keys.containsAll(listOf("Pick from the list", "Close the list")))
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(WORKSPACE))
    }

    /** Such as its bar over selected words. */
    @Test
    fun androidsOwnPartsAreDarkOnAPhoneInLightMode() {
        assertTrue(compose.activity.resources.configuration.isNightModeActive)
    }

    @Test
    fun aTurnedPhoneStillHasWhatWasShared() {
        waitFor(hasText(WORKSPACE))
        val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Look at this")
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        compose.runOnUiThread { instrumentation.callActivityOnNewIntent(compose.activity, intent) }
        waitFor(hasText("Add to a chat"))
        compose.activityRule.scenario.recreate()
        waitFor(hasText("Add to a chat"))
        waitFor(hasText("Look at this"))
        compose.onNodeWithContentDescription("Close").performClick()
        comeBackFromTheOtherApp()
        compose.activityRule.scenario.recreate()
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText("Add to a chat").assertDoesNotExist()
    }

    @Test
    fun aNewChatOnlyResumesWritingIfTheFieldWasOpen() {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasSetTextAction())
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("New chat").performClick()
        val writing = hasSetTextAction() and isFocused()
        waitFor(writing)
        compose.onNode(writing).performTextInput("Match this layout")
        compose.activityRule.scenario.recreate()
        waitFor(writing and hasText("Match this layout"))
        compose.pressBack()
        compose.onNode(hasSetTextAction()).assertIsNotFocused()
        compose.activityRule.scenario.recreate()
        waitFor(hasSetTextAction() and hasText("Match this layout"))
        compose.onNode(hasSetTextAction()).assertIsNotFocused()
    }

    @Test
    fun aNewSessionOnlyResumesWritingIfTheFieldWasOpen() {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText("Plan, ask, build…").performClick()
        val writing = hasSetTextAction() and isFocused()
        waitFor(writing)
        compose.onNode(writing).performTextInput("Match this")
        compose.activityRule.scenario.recreate()
        waitFor(writing and hasText("Match this"))
        compose.onNode(writing).performTextInput(" layout")
        waitFor(writing and hasText("Match this layout"))
        compose.pressBack()
        compose.onNode(hasSetTextAction()).assertIsNotFocused()
        compose.activityRule.scenario.recreate()
        waitFor(hasSetTextAction() and hasText("Match this layout"))
        compose.onNode(hasSetTextAction()).assertIsNotFocused()
    }

    @Test
    fun aTurnedPhoneStaysInTheSession() {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasText(SESSION, substring = true))
        val instrumentation = InstrumentationRegistry.getInstrumentation()

        fun play(scene: String) {
            val intent = Intent().putExtra("scene", scene)
            compose.runOnUiThread { instrumentation.callActivityOnNewIntent(compose.activity, intent) }
        }
        // Another session needs the person, who sees that only when they come from Home.
        play("elsewhere")
        compose.waitForIdle()
        compose.activityRule.scenario.recreate()
        waitFor(hasSetTextAction())
        waitFor(hasText(SESSION, substring = true))
        compose.activityRule.scenario.recreate()
        waitFor(hasText(SESSION, substring = true))

        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText("Needs you", substring = true) or hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasText(OTHER, substring = true))
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(WORKSPACE))
    }

    private fun turnWhileOpen(
        query: String,
        choice: String,
        opened: String,
    ) {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasSetTextAction())
        val field = compose.onNode(hasSetTextAction())
        field.performClick().performTextInput("use $query")
        val suggestion = hasText(choice) and !hasSetTextAction()
        waitFor(suggestion)
        compose.onNode(suggestion).performClick()
        field.performTextInputSelection(TextRange(2))
        val draft = field.fetchSemanticsNode().config[SemanticsProperties.InputText]
        field.performTouchInput { longClick(percentOffset(.18f, .5f)) }
        compose.onNodeWithText("Open").performClick()
        waitFor(hasText(opened))
        compose.activityRule.scenario.recreate()
        waitFor(hasText(opened))
        compose.onNodeWithText(opened).assertIsDisplayed()
        compose.pressBack()
        field.assertIsFocused()
        assertEquals(draft, field.fetchSemanticsNode().config[SemanticsProperties.InputText])
        assertEquals(TextRange(2), field.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    }

    @Test
    fun turnWithAFolderOpen() = turnWhileOpen("@load", "loading/", "loader.tsx")

    @Test
    fun turnWithASkillOpen() = turnWhileOpen("/par", "parity", "Match each phone to the desktop.")

    @Test
    fun turnWithAFileOpen() = turnWhileOpen("@run-stream", "run-stream.tsx", "run-stream.tsx")

    @Test
    fun turnWithAReviewOpen() = turnWhileOpen("#412", "#412", "Workspace status")

    @Test
    fun aTurnedPhoneKeepsTheSizeOfCode() {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasSetTextAction())
        compose.onNodeWithContentDescription("More").performClick()
        waitFor(hasText("Changes, ", substring = true))
        compose.onNodeWithText("Changes, ", substring = true).performClick()
        waitFor(hasText(FILE))
        compose.onNodeWithText(FILE).performClick()
        waitFor(hasText(LINE, substring = true))
        val line = { compose.onNodeWithText(LINE, substring = true).getBoundsInRoot().height }
        val before = line()
        compose.onRoot().performTouchInput {
            val middle = Offset(centerX, height * .4f)
            val far = Offset(0f, 60f)
            pinch(middle - far, middle - far * 2f, middle + far, middle + far * 2f)
        }
        compose.waitForIdle()
        val large = line()
        assertTrue("$before $large", large > before * 1.3f)

        compose.activityRule.scenario.recreate()
        waitFor(hasText(LINE, substring = true))
        assertEquals(large.value, line().value, 1f)
        repeat(3) { compose.onNodeWithContentDescription("Back").performClick() }
        waitFor(hasText(WORKSPACE))
    }

    /** Else the words would go as one more message, and the old one would stay. */
    @Test
    fun aTurnedPhoneStillChangesTheMessage() {
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasText(MESSAGE))
        compose.onNodeWithText(MESSAGE).performTouchInput { longClick() }
        waitFor(hasText("Edit and send again"))
        compose.onNodeWithText("Edit and send again").performClick()
        waitFor(hasText(MESSAGE) and hasSetTextAction())
        compose.onNode(hasSetTextAction()).performTextReplacement("and on Android?")
        compose.activityRule.scenario.recreate()
        waitFor(hasText("and on Android?") and hasSetTextAction())
        waitFor(hasText("Editing your message"))
        val sends = compose.activity.phone.sends
        sends.isFull = true
        compose.onNodeWithContentDescription("Send").performClick()
        waitFor(hasText("Phone is full, not saved"))
        sends.isFull = false
        compose.onNodeWithText("Editing your message").assertExists()
        compose.onNodeWithContentDescription("Stop changing").performClick()
        compose.onNodeWithText("and on Android?").assertDoesNotExist()
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(WORKSPACE))
    }

    @Test
    fun aTurnedPhoneStillBringsBackWhatWasClosed() {
        fun pickMore(what: String) {
            compose.onNodeWithContentDescription("More").performClick()
            waitFor(hasText(what))
            compose.onNodeWithText(what).performClick()
        }
        waitFor(hasText(WORKSPACE))
        compose.onNodeWithText(WORKSPACE).performClick()
        waitFor(hasContentDescription("More"))
        compose.onNode(hasSetTextAction()).performTextInput("/clear")
        compose.onNodeWithContentDescription("Send").performClick()
        waitFor(hasText(WORKSPACE) and hasText("zeros"))
        compose.onNode(hasSetTextAction()).performTextInput("Try the new easing")
        waitFor(hasText("Try the new easing"))
        pickMore("Close chat")
        waitFor(hasText("Undo"))
        compose.activityRule.scenario.recreate()
        waitFor(hasText("Undo"))
        compose.onNodeWithText("Try the new easing").assertDoesNotExist()
        compose.onNodeWithText("Undo").performClick()
        waitFor(hasText("Try the new easing"))
        compose.onNode(hasText(WORKSPACE) and hasText("zeros")).assertExists()
    }

    private companion object {
        const val FILE = "ActivityLead.swift"
        const val LINE = "easing: .desktop,"
        const val WORKSPACE = "iOS native redesign"
        const val SESSION = "Working rows"
        const val OTHER = "Release note"
        const val MESSAGE = "how does the run stream loader work on iOS?"

        /** In milliseconds, for the slowest emulator. */
        const val WAIT = 20_000L
    }
}
