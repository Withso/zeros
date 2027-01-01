package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.session.above.PlanCardTest.Companion.NOTE
import build.zeros.android.session.above.PlanCardTest.Companion.PLAN
import build.zeros.android.useAppWindow
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.core.markdown.blocksOf
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.design.ZerosType
import build.zeros.session.above.PlanScreen
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A plan as its drawing shows it alone on the screen. */
@RunWith(AndroidJUnit4::class)
class PlanScreenTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val answers = mutableListOf<Answer>()
    private var copies = 0
    private var retries = 0

    private fun assertShows(vararg words: String) {
        for (word in words) compose.onNodeWithText(word).assertIsDisplayed()
    }

    private fun button(word: String) = compose.onNode(hasText(word) and hasClickAction())

    private var delivery by mutableStateOf<Delivery>(Delivery.Waiting)
    private var plan by mutableStateOf(DRAWN)
    private var fontScale by mutableStateOf<Float?>(null)
    private var backs = 0

    private fun openScreen(words: String = "") {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                OnPhone {
                    val density = LocalDensity.current
                    val shown = Density(density.density, fontScale ?: density.fontScale)
                    CompositionLocalProvider(LocalDensity provides shown) {
                        PlanScreen(
                            plan = plan,
                            delivery = delivery,
                            words = words,
                            onBack = { backs++ },
                            onCopy = { copies++ },
                            onAnswer = { answers += it },
                            onRetry = { retries++ },
                            session = "Working rows",
                        ) { markdown, modifier -> Drawn(markdown, modifier) }
                    }
                }
            }
        }
        letStand()
    }

    private fun letStand() {
        compose.waitForIdle()
        compose.mainClock.advanceTimeBy(600)
    }

    private fun picture(name: String) = AboveStage(compose).screenshot(name)

    @Test
    fun thePlanOpened() {
        openScreen()
        assertShows("Plan", "Working rows", "Working rows use the run stream", "Reject", "Approve")
        picture("session-059")
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithContentDescription("Copy the plan").performClick()
        assertEquals(1 to 1, backs to copies)
        button("Reject").performClick()
        button("Approve").performClick()
        assertEquals(listOf(Answer.Reject(), Answer.Approve()), answers)

        compose.onNodeWithContentDescription("More choices").performClick()
        assertShows("Approve", "Implement in new chat")
        compose.onNodeWithText("Reject").assertDoesNotExist()
        compose.onNodeWithContentDescription("More choices").assertDoesNotExist()
        picture("session-059-more")
        button("Approve").performClick()
        assertEquals(listOf(Answer.Reject(), Answer.Approve(), Answer.Approve()), answers)
        compose.onNodeWithContentDescription("More choices").performClick()
        button("Implement in new chat").performClick()
        assertEquals(Answer.ImplementInNewChat, answers.last())
    }

    @Test
    fun theOpenedPlanWithWordsAndItsAnswer() {
        openScreen(NOTE)
        button("Approve with note").performClick()
        assertEquals(listOf<Answer>(Answer.Approve(NOTE)), answers)
        delivery = Delivery.Answering(Answer.Approve(NOTE))
        letStand()
        button("Approve with note").performClick()
        assertEquals("it is on its way", 1, answers.size)
        delivery = Delivery.NotDelivered(Answer.Approve(NOTE))
        letStand()
        assertShows("Your answer didn’t arrive.")
        picture("session-059-again")
        button("Try again").performClick()
        assertEquals(1, retries)
    }

    @Test
    fun aLongPlanInLargeType() {
        fontScale = 2f
        plan =
            PLAN.copy(
                text =
                    DRAWN.text + List(60) { "\n- Step ${it + 1} of a very long plan" }.joinToString(""),
            )
        openScreen()
        assertShows("Reject", "Approve")
        picture("session-059-large")
        compose.onNodeWithText("Step 60 of a very long plan", substring = true).performScrollTo().assertIsDisplayed()
        val title = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading) and hasText("Plan"))
        title.assertIsDisplayed()
        val copy = compose.onNode(hasContentDescription("Copy the plan"))
        copy.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.OnClick))
        val touch = copy.fetchSemanticsNode()
        with(touch.layoutInfo.density) { assertTrue(touch.touchBoundsInRoot.width.toDp() >= 48.dp) }
    }

    /** As the chat draws it. */
    @Composable
    private fun Drawn(
        markdown: String,
        modifier: Modifier,
    ) = AnswerText(remember(markdown) { blocksOf(markdown) }, AnswerActions({}, {}, {}, { _, _ -> null }), modifier)

    private companion object {
        val DRAWN =
            PLAN.copy(
                text =
                    """
                    # Working rows use the run stream

                    1. Use the run stream for working rows in [ActivityLead.swift](/workspace/ios/ActivityLead.swift). Idle rows keep the puzzle.
                    2. Match the easing of the desktop. The curve stands in run-stream.tsx; take its four numbers.
                    3. Make the snapshots again, on both text sizes.
                    4. Update the design gallery and its test.

                    ## How I check it

                    - All 51 tests on the simulator
                    - A film of one row beside the desktop
                    - Reduced motion: the mark rests

                    ## Not touched

                    The start animation and pull to refresh. Both already use the run stream.

                    ## Risk

                    Low. One line decides which loader a row gets, and it can be turned back.
                    """.trimIndent(),
            )
    }
}
