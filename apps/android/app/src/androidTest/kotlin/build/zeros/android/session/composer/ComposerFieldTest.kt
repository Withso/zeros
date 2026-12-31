package build.zeros.android.session.composer

import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.material3.Text
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.composer.ComposerSamples.Companion.MATCH
import build.zeros.android.session.composer.ComposerSamples.Companion.PARITY
import build.zeros.android.session.composer.ComposerSamples.Companion.SIX
import build.zeros.android.touch
import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerLook
import build.zeros.composer.SendLook
import build.zeros.composer.StopLook
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 1 to 14: the field itself. */
@RunWith(AndroidJUnit4::class)
class ComposerFieldTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }
    private val on get() = screen.look.copy(send = SendLook.On)

    @Before
    fun show() = screen.show()

    private fun field() = rule.onNode(hasSetTextAction())

    private fun button(label: String) = rule.onNodeWithContentDescription(label)

    @Test
    fun atRestItIsOneLine() {
        button("Send").assertDoesNotExist()
        rule.onNodeWithText("Full access").assertDoesNotExist()
        screen.save(1)
        field().performClick()
        rule.waitForIdle()
        field().assertIsFocused()
        button("Send").assertIsNotEnabled()
    }

    /** As when the workspace is put away while the person writes. */
    @Test
    fun aFieldThatGoesIsNotWrittenInAnyMore() {
        screen.write()
        field().assertIsFocused()
        screen.canWrite = false
        rule.waitForIdle()
        assertFalse(screen.state.isFocused)
        screen.canWrite = true
        rule.waitForIdle()
        button("Send").assertDoesNotExist()
    }

    @Test
    fun openWithNothingWritten() {
        screen.write()
        field().assertIsFocused()
        button("Send").assertIsNotEnabled()
        rule.onNodeWithText("Opus 5.6").assertExists()
        rule.onNodeWithText("Full access").assertDoesNotExist()
        screen.save(2)
    }

    @Test
    fun typing() {
        screen.write()
        field().performTextInput(PARITY)
        assertEquals(PARITY, screen.state.words.words.text)
        assertEquals(1, screen.actions.insertions)
        screen.look = on
        button("Send").assertIsEnabled().performClick()
        assertEquals(listOf("send"), screen.actions.done)
        screen.save(3)
    }

    @Test
    fun replacingTheModelControlsKeepsTheSameDraft() {
        screen.write(MATCH, on)
        screen.controls = { Text("Project") }
        rule.onNodeWithText("Project").assertExists()
        rule.onNodeWithText("Opus 5.6").assertDoesNotExist()
        button("Add photos or files").assertExists()
        field().assertIsFocused().performTextInput(" again")
        screen.controls = null
        rule.onNodeWithText("Opus 5.6").assertExists()
        assertEquals("$MATCH again", screen.state.words.words.text)
        button("Send").assertIsEnabled().performClick()
        assertEquals(listOf("send"), screen.actions.done)
    }

    @Test
    fun theWordsCanBeReadToAPersonAtRest() {
        screen.rest(on, Words("Match this layout"))
        val node = field().fetchSemanticsNode()
        val read =
            rule.runOnUiThread {
                val view = (node.root as ViewRootForTest).view
                checkNotNull(view.accessibilityNodeProvider.createAccessibilityNodeInfo(node.id))
            }
        assertTrue(read.isVisibleToUser)
        assertEquals("Match this layout", "${read.text}")
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun deleteInFrontOfTheFirstLetter() {
        screen.write(Words("abc"), on)
        field().performTextInputSelection(TextRange.Zero)
        field().performKeyInput { pressKey(Key.Backspace) }
        field().performKeyInput { pressKey(Key.Delete) }
        rule.waitForIdle()
        assertEquals("bc", screen.state.words.words.text)
        assertEquals(0, screen.actions.insertions)
    }

    @Test
    fun sixLinesAndThenTheWholeHeight() {
        screen.write(SIX, on)
        screen.save(4)
        val before = field().getUnclippedBoundsInRoot()
        button("Open the field").performClick()
        rule.waitForIdle()
        screen.save(5)
        val after = field().getUnclippedBoundsInRoot()
        assert(after.bottom - after.top > (before.bottom - before.top) * 1.8f) { "from $before to $after" }
        field().assertIsFocused()
        button("Make the field small").performClick()
        button("Open the field").assertExists()
    }

    @Test
    fun aNewChat() {
        screen.write("", screen.look.copy(hint = ComposerHint.NewChat))
        field().assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText))
        rule.onNodeWithText("Plan, ask, build…", useUnmergedTree = true).assertExists()
        screen.save(6)
    }

    @Test
    fun stopHasItsOwnPlace() {
        screen.rest(screen.look.copy(stop = StopLook.Ready))
        screen.save(8)
        screen.write("also update the design gallery", on.copy(stop = StopLook.Ready))
        screen.save(9)
        button("Stop the agent").performClick()
        button("Send").performClick()
        assertEquals(listOf("stop", "send"), screen.actions.done)
        screen.look = screen.look.copy(stop = StopLook.Stopping)
        button("Stopping").assertExists()
        button("Dictate").assertDoesNotExist()
        screen.save("composer-009-stopping")
    }

    @Test
    fun anAccessibilitySendDoesNotInheritThePreviousTouch() {
        screen.rest(on, Words("First"))
        val point = button("Send").fetchSemanticsNode().boundsInWindow.center
        val sent = rule.touch(point, SystemClock.uptimeMillis())
        val working = screen.look.copy(send = SendLook.Off, stop = StopLook.Ready)
        screen.rest(working)
        check(button("Stop the agent").fetchSemanticsNode().boundsInWindow.contains(point))
        rule.touch(point, sent + 80)
        assertEquals(listOf("send"), screen.actions.done)

        screen.rest(on, Words("Next"))
        button("Send").performSemanticsAction(SemanticsActions.OnClick)
        screen.rest(working)
        check(button("Stop the agent").fetchSemanticsNode().boundsInWindow.contains(point))
        rule.touch(point, sent + 240)
        assertEquals(listOf("send", "send", "stop"), screen.actions.done)
    }

    @Test
    fun sendWaitsForAnUpload() {
        val film = screen.samples.film(TileState.Uploading(24_320_000)).let { it.copy(content = withoutPicture(it)) }
        screen.write(MATCH, on.copy(send = SendLook.Waits, tiles = listOf(screen.samples.shot(), film)))
        screen.save(10)
        button("Waits for the upload").performClick()
        assertEquals(listOf("send"), screen.actions.done)
    }

    @Test
    fun aWaitingMessageIsChanged() {
        screen.write(
            "then make a film of four working rows, one of them with reduced motion",
            on.copy(isChanging = true),
        )
        rule.onNodeWithText("Editing queued message").assertExists()
        screen.save(11)
        button("Save").performClick()
        button("Stop changing").performClick()
        assertEquals(listOf("send", "stop changing"), screen.actions.done)
    }

    @Test
    fun withARealKeyboardTheChatGetsTheRoom() {
        screen.write(Words(PARITY), on, keyboard = 0.dp)
        field().assertIsFocused()
        screen.save(13)
    }

    private fun withoutPicture(tile: Tile) = (tile.content as TileContent.File).copy(preview = null)

    @Test
    fun everythingIsAtLeastAsHighAsItWasDrawn() {
        rule.onNodeWithContentDescription("Dictate").assertHeightIsEqualTo(48.dp)
        screen.look = ComposerLook()
        screen.write()
        rule.onNodeWithText("No agent").assertExists()
    }
}
