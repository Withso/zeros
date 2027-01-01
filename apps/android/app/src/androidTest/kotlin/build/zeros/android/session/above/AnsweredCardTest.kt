package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.asks.Answered.Outcome
import build.zeros.core.asks.Answered.Questions
import build.zeros.session.above.AnsweredCard
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What stays in the chat of a question. */
@RunWith(AndroidJUnit4::class)
class AnsweredCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.finished) }

    @Before
    fun open() = stage.open()

    /** At the height it has in the drawing, for it stands in the chat and not above the field. */
    private fun show(
        outcome: Outcome,
        vararg items: Questions.Item,
    ) {
        val below = if (stage.fontScale == null) 429.dp else 8.dp
        stage.show {
            AnsweredCard(Questions(outcome, items.toList()), Modifier.padding(start = 4.dp, end = 4.dp, bottom = below))
        }
    }

    @Test
    fun questionsAndAnswers() {
        show(Outcome.Yes, LOADER, MOTION)
        compose.onNode(!hasText(LOADER.question) and hasText("Run stream")).assertIsDisplayed()
        compose.onNode(!hasText(MOTION.question) and hasText("The mark rests")).assertExists()
        stage.buttons().assertCountEquals(0)
        stage.screenshot("session-067-cards")
    }

    @Test
    fun whatIsNotShown() {
        val key = Questions.Item("Key for the upload", null, isSecret = true)
        show(Outcome.Yes, key, Questions.Item("Due date", null, false), Questions.Item("Title", "", false))
        compose.onNode(!hasText("Key for the upload") and hasText("Answered")).assertIsDisplayed()
        compose.onAllNodes(hasText("No answer")).assertCountEquals(2)
        stage.screenshot("session-067-secret")
    }

    @Test
    fun withoutAnAnswer() {
        val words =
            mapOf(
                Outcome.No to "Declined",
                Outcome.Dismissed to "Skipped",
                Outcome.NoTime to "Not answered in time",
                Outcome.Stopped to "Stopped before an answer",
            )
        for ((outcome, word) in words) {
            show(outcome, LOADER.copy(answer = null), MOTION.copy(answer = null))
            compose
                .onNode(
                    !hasText(LOADER.question) and !hasText(MOTION.question) and hasText(word),
                ).assertIsDisplayed()
        }
        stage.screenshot("session-067-stopped")
        show(Outcome.Dismissed)
        compose.onNodeWithText("Skipped").assertIsDisplayed()
        show(Outcome.Yes)
        compose.onNodeWithText("No answer").assertDoesNotExist()
    }

    @Test
    fun longWordsAndLargeType() {
        stage.fontScale = 2f
        val words = "The run stream, but only for rows that you can see, and never two of them in the same rhythm."
        show(Outcome.Yes, LOADER.copy(answer = words), MOTION)
        compose.onNodeWithText(words).assertIsDisplayed()
        compose.onNodeWithText("The mark rests").assertIsDisplayed()
        stage.screenshot("session-067-large")
        show(Outcome.Yes, LOADER.copy(answer = HUGE_WORD))
        compose.assertHugeWordIsBroken()
    }

    private companion object {
        val LOADER = Questions.Item("Which loader should a working row show?", "Run stream", isSecret = false)
        val MOTION = Questions.Item("What about people who turned off motion?", "The mark rests", isSecret = false)
    }
}
