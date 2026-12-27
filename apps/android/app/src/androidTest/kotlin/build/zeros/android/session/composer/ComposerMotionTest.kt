package build.zeros.android.session.composer

import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.test.ComposeUiTestConfig
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.composer.Words
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 1 to 5: the way from one line to the open field and back. */
@RunWith(AndroidJUnit4::class)
class ComposerMotionTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }

    @Before
    fun show() = screen.show()

    @Test
    fun itOpensAndClosesInOneMovement() {
        screen.rest()
        val atRest = rule.places()
        rule.mainClock.autoAdvance = false
        screen.state.write()
        rule.goOn(HALFWAY)
        val opening = rule.places()
        rule.goOn(REST)
        val open = rule.places()
        assertBetween(opening, atRest, open)
        rule.mainClock.autoAdvance = true

        screen.write()
        val writing = rule.places()
        // Nobody goes back in the moment the keyboard comes.
        SystemClock.sleep(LATER)
        rule.mainClock.autoAdvance = false
        screen.keyboard = 0.dp
        rule.goOn(HALFWAY)
        assertBetween(rule.places(), writing, atRest)
        // They go with the field, and not before it.
        rule.onNodeWithText("Full access").assertExists()
        rule.goOn(REST)
        assertEquals(atRest, rule.places())
        rule.onNodeWithText("Full access").assertDoesNotExist()
        rule.onNodeWithContentDescription("Send").assertDoesNotExist()
    }

    /** Composer 16. Android moves its keyboard by itself, and the field above must not fall in between. */
    @Test
    fun thePhotosAndTheKeyboardChangePlacesInOneMovement() {
        assumeTrue(screen.photoWindow != null)
        screen.write()
        val aboveKeyboard = top()
        rule.onNodeWithContentDescription("Add photos or files").performClick()
        rule.waitForIdle()
        rule.mainClock.autoAdvance = false
        rule.onNodeWithText("Photos").performClick()
        val up = way { ComposerScreen.KEYBOARD * (1 - it) }
        assertTrue("$up", up.first() == aboveKeyboard && up.last() < aboveKeyboard)
        assertEquals("only up", up.sortedDescending(), up)
        assertTrue("not at once: $up", up.toSet().size > 5)

        rule.onNodeWithContentDescription("Close").performClick()
        val down = way { ComposerScreen.KEYBOARD * it }
        assertEquals(aboveKeyboard, down.last())
        assertEquals("only down", down.sorted(), down)
        assertTrue("not at once: $down", down.toSet().size > 5)
        rule.onNodeWithText("Photos").assertDoesNotExist()
    }

    private fun top() = rule.onNodeWithContentDescription("Add photos or files").getUnclippedBoundsInRoot().top

    /** Where the field stands on each picture, while the keyboard goes its way in 15 of them. */
    private fun way(keyboard: (Float) -> Dp) =
        List(REST) {
            screen.keyboard = keyboard(minOf(it / 15f, 1f))
            rule.goOn(1)
            top()
        }

    private fun assertBetween(
        now: Places,
        from: Places,
        to: Places,
    ) {
        for ((name, place) in Places.all) {
            val (low, high) = listOf(place(from), place(to)).sorted()
            assertTrue("$name: ${place(now)} between $low and $high", place(now) > low && place(now) < high)
        }
    }
}

/** Composer 2 on a phone whose animations are switched off. */
@RunWith(AndroidJUnit4::class)
class ComposerWithoutMotionTest {
    @get:Rule
    val rule =
        createAndroidComposeRule<ComponentActivity>(
            ComposeUiTestConfig(
                object : MotionDurationScale {
                    override val scaleFactor = 0f
                },
            ),
        )

    private val screen by lazy { ComposerScreen(rule) }

    @Test
    fun itOpensAtOnce() {
        screen.show()
        screen.rest(words = Words("Match this layout"))
        rule.mainClock.autoAdvance = false
        screen.state.write()
        rule.goOn(4)
        val soon = rule.places()
        rule.goOn(REST)
        assertEquals(rule.places(), soon)
    }
}

/** Where the parts of the field stand. */
private data class Places(
    /** From the words down to the row of the buttons. */
    val rise: Dp,
    val words: Dp,
    val plus: Dp,
    val microphone: Dp,
) {
    companion object {
        val all =
            listOf<Pair<String, (Places) -> Dp>>(
                "rise" to Places::rise,
                "words" to Places::words,
                "plus" to Places::plus,
                "microphone" to Places::microphone,
            )
    }
}

/** Picture by picture, as on a phone. */
private fun AndroidComposeTestRule<*, *>.goOn(pictures: Int) =
    repeat(pictures) {
        waitForIdle()
        mainClock.advanceTimeByFrame()
    }

private const val HALFWAY = 6
private const val REST = 40
private const val LATER = 1_000L

private fun AndroidComposeTestRule<*, *>.places(): Places {
    val words = onNode(hasSetTextAction()).getUnclippedBoundsInRoot()
    val plus = onNodeWithContentDescription("Add photos or files").getUnclippedBoundsInRoot()
    val microphone = onNodeWithContentDescription("Dictate").getUnclippedBoundsInRoot()
    return Places(plus.top - words.top, words.left, plus.left, microphone.left)
}
