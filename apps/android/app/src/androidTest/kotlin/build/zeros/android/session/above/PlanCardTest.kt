package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.turns.Working
import build.zeros.design.ZerosColors
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.DecidedPlanCard
import build.zeros.session.above.FoldedApproval
import build.zeros.session.above.PlanCard
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** A plan as its drawings show it: its card, and after it was decided. */
@RunWith(AndroidJUnit4::class)
class PlanCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.planning).apply { open() } }
    private val answers = mutableListOf<Answer>()
    private var opens = 0
    private var copies = 0
    private var retries = 0

    private fun show(
        plan: Plan = PLAN,
        words: String = "",
        delivery: Delivery = Delivery.Waiting,
        count: Int = 1,
        isNew: Boolean = false,
    ) {
        answers.clear()
        retries = 0
        val menu = AboveMenu()
        val card = @Composable {
            PlanCard(
                waiting = WaitingAsk(plan, delivery, Instant.EPOCH),
                count = count,
                words = words,
                onAnswer = { answers += it },
                onRetry = { retries++ },
                onOpen = { opens++ },
                onCopy = { copies++ },
                menu = menu,
            )
        }
        stage.show(isNew, menu, words.ifEmpty { null }) { card() }
    }

    private fun assertShows(vararg words: String) {
        for (word in words) compose.onNodeWithText(word).assertIsDisplayed()
    }

    private fun button(word: String) = compose.onNode(hasText(word) and hasClickAction())

    @Test
    fun aPlanIsReady() {
        show()
        assertShows("Plan ready for review", "Reject", "Approve")
        stage.screenshot("session-058")
        stage.buttons().assertCountEquals(5)
        stage.icon("Copy the plan").performClick()
        stage.icon("Open the plan").performClick()
        assertEquals(1 to 1, copies to opens)
        stage.press("Approve")
        assertEquals(listOf<Answer>(Answer.Approve()), answers)
        show()
        stage.press("Reject")
        assertEquals(listOf<Answer>(Answer.Reject()), answers)

        show(count = 2)
        assertShows("1 of 2")
        stage.icon("More choices").performClick()
        stage.screenshot("session-058-more")
        stage.press("Implement in new chat")
        assertEquals(listOf<Answer>(Answer.ImplementInNewChat), answers)
        show(isNew = true)
        stage.press("Approve")
        assertEquals("the card just came", emptyList<Answer>(), answers)
    }

    @Test
    fun theMenuOffersTheSameApprovalBeforeStartingAnotherChat() {
        for (note in listOf(null, NOTE)) {
            show(words = note.orEmpty())
            stage.icon("More choices").performClick()
            val label = if (note == null) "Approve" else "Approve with note"
            val approve = compose.onNode(hasText(label) and hasClickAction() and !stage.isInCards)
            val implement = button("Implement in new chat").assertIsDisplayed()
            approve.assertIsDisplayed().assertIsEnabled()
            assertTrue(approve.fetchSemanticsNode().boundsInRoot.top < implement.fetchSemanticsNode().boundsInRoot.top)
            approve.performClick()
            assertEquals(listOf<Answer>(Answer.Approve(note)), answers)
        }
    }

    @Test
    fun sayWhatToChange() {
        show(words = "$NOTE ")
        assertShows("Plan ready for review", "Reject", "Approve with note")
        stage.screenshot("session-060")
        stage.press("Approve with note")
        assertEquals(listOf<Answer>(Answer.Approve(NOTE)), answers)
        show(words = NOTE)
        stage.press("Reject")
        assertEquals(listOf<Answer>(Answer.Reject(NOTE)), answers)
        show(words = "  ")
        assertShows("Approve")
    }

    @Test
    fun anAnswerThatIsOff() {
        val parked = PLAN.copy(source = Plan.Source.Parked, canApprove = false, canReject = false)
        val why = "The agent stopped waiting. You can still write what to change."
        show(parked)
        assertShows(why)
        stage.screenshot("session-058-off")
        button("Reject").assertIsNotEnabled()
        button("Approve").assertIsNotEnabled()
        // Its arrow isn't the brightest thing of the card then.
        val arrow = stage.icon("More choices").captureToImage().toPixelMap()
        assertEquals(ZerosColors.bg4, arrow[arrow.width / 4, arrow.height / 2])
        stage.icon("More choices").performClick()
        compose.onNode(hasText("Approve") and !stage.isInCards).assertDoesNotExist()
        stage.press("Implement in new chat")
        assertEquals(listOf<Answer>(Answer.ImplementInNewChat), answers)
        show(parked, NOTE)
        assertShows(why)
        button("Approve with note").assertIsNotEnabled()
        stage.press("Reject")
        assertEquals(listOf<Answer>(Answer.Reject(NOTE)), answers)

        show(PLAN.copy(canApprove = false))
        assertShows("This plan can’t be approved from here.")
        button("Reject").assertIsEnabled()
        show(PLAN.copy(canReject = false))
        assertShows("To reject it, write what to change.")
        button("Reject").assertIsNotEnabled()
        show(PLAN.copy(canReject = false), NOTE)
        compose.onNodeWithText("To reject it, write what to change.").assertDoesNotExist()
        button("Reject").assertIsEnabled()
        show(PLAN.copy(text = " "))
        compose.onNodeWithContentDescription("More choices").assertDoesNotExist()
    }

    @Test
    fun theAnswerIsOnItsWayOrDidNotArrive() {
        show(delivery = Delivery.Answering(Answer.Approve()))
        stage.press("Approve")
        assertEquals(emptyList<Answer>(), answers)
        show(delivery = Delivery.NotDelivered(Answer.Approve(NOTE)))
        assertShows("Your answer didn’t arrive.", "Reject")
        stage.screenshot("session-058-again")
        stage.press("Try again")
        assertEquals(1, retries)
        show(delivery = Delivery.NotDelivered(Answer.Reject()))
        assertShows("Approve")
        stage.press("Try again")
        assertEquals(1, retries)
        show(words = NOTE, delivery = Delivery.NotDelivered(Answer.Approve()))
        stage.press("Approve with note")
        assertEquals("other words are another answer", listOf<Answer>(Answer.Approve(NOTE)), answers)
    }

    @Test
    fun theFoldedPlan() {
        stage.show { FoldedApproval(WaitingAsk(PLAN, Delivery.Waiting, Instant.EPOCH), { opens++ }) }
        assertShows("Plan ready for review")
        stage.press("Answer")
        assertEquals(1, opens)
    }

    @Test
    fun aDecidedPlanInTheChat() {
        stage.behind = SessionSamples.asking
        stage.show {
            Column(Modifier.padding(4.dp), Arrangement.spacedBy(14.dp)) {
                DecidedPlanCard("Working rows use the run stream", isApproved = false, { opens++ })
                DecidedPlanCard("Working rows and archived rows", isApproved = true, { opens += 10 })
                DecidedPlanCard("A plan with a name that is a lot longer than one line of a phone", true, {})
            }
        }
        assertShows("Plan rejected", "Working rows and archived rows")
        stage.screenshot("session-061-cards")
        compose.onNodeWithText("Working rows use the run stream").performClick()
        compose.onNodeWithText("Working rows and archived rows").performClick()
        assertEquals(11, opens)
    }

    @Test
    fun largeType() {
        stage.fontScale = 2f
        show()
        assertShows("Reject", "Approve")
        // As in frame 14: the white one is on top, and the title begins at the edge.
        val (yes, no) = listOf("Approve", "Reject").map { button(it).fetchSemanticsNode().boundsInRoot }
        assertTrue(yes.bottom < no.top)
        stage.screenshot("session-058-large")
        stage.fontScale = 1.3f
        show(words = NOTE)
        assertShows("Approve with note")
        stage.screenshot("session-060-larger")
    }

    /** As high as the drawn field with two rows. */
    internal companion object {
        const val NOTE = "leave the gallery out, and add the archived rows"
        val PLAN =
            Plan(
                id = "plan",
                chatId = "chat",
                agent = ServerValue.Known(AgentId.Claude),
                executionId = "run",
                text =
                    "# Working rows use the run stream\n\n" +
                        "1. Use the run stream for working rows. Idle rows keep the puzzle.\n" +
                        "2. Match the easing of the desktop.\n3. Make the snapshots again, on both text sizes.\n\n" +
                        "The start animation and pull to refresh. Both already use the run stream.",
                source = Plan.Source.Live,
                canApprove = true,
                canReject = true,
            )
    }
}
