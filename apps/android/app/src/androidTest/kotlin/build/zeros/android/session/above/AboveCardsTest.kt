package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Approval
import build.zeros.core.asks.AsksState
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Form
import build.zeros.core.asks.Plan
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.send.MessageContent
import build.zeros.core.send.QueueRow
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import build.zeros.core.trouble.Trouble
import build.zeros.session.above.AboveActions
import build.zeros.session.above.AboveCards
import build.zeros.session.above.AboveState
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** The cards as one: what each leaves for the others, and what stays when one of them goes for a while. */
@RunWith(AndroidJUnit4::class)
class AboveCardsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose) }
    private var state by mutableStateOf(DeskState())
    private val above = AboveState()

    @Before
    fun open() = stage.open()

    private fun show(state: DeskState) {
        this.state = state
        stage.show(menu = above.menu) {
            AboveCards(this@AboveCardsTest.state, above, Nothing, isWriting = false, words = "")
        }
    }

    /** The message field and the last button of the card on top stand between the edges of the screen. */
    private fun assertAllIsInSight(button: String) {
        compose.onNode(hasText(button) and hasClickAction()).assertIsDisplayed()
        compose.onNodeWithText("Send follow up").assertIsDisplayed()
    }

    @Test
    fun aHiddenPlanCannotTakeAnEditOrAnswerFromTheField() {
        var hidden by mutableStateOf(false)
        val ask = Plan("plan", "chat", CLAUDE, "run", "Change the menu", Plan.Source.Live, true, true)
        val desk = DeskState(asks = asks(ask), send = waiting(1))
        val front = desk.asks.waiting.first()
        stage.show(menu = above.menu) {
            AboveCards(desk, above, Nothing, isWriting = false, words = "", isHidden = hidden)
        }
        compose.mainClock.advanceTimeBy(600)
        compose.runOnIdle { hidden = true }
        compose.runOnIdle {
            check(!above.take("Keep the draft", front) { error("Hidden plan") })
            hidden = false
            above.isNotSaved = true
        }
        compose.mainClock.advanceTimeBy(600)
        compose.runOnIdle {
            check(!above.take("Recovered text", front) { error("Recovery is not an answer") })
            above.isNotSaved = false
        }
        compose.runOnIdle { check(!above.take("Too soon", front) { error("Too early") }) }
        compose.mainClock.advanceTimeBy(600)
        compose.runOnIdle {
            check(above.take("Keep the menu", front) { check(it == Answer.Reject("Keep the menu")) })
        }
    }

    @Test
    fun aReplacementPlanCannotTakeWordsForAnEarlierExecution() {
        val ask = Plan("plan", "chat", CLAUDE, "run", "Change the menu", Plan.Source.Live, true, true)
        show(DeskState(asks = asks(ask)))
        compose.mainClock.advanceTimeBy(600)
        compose.runOnIdle {
            val next = asks(ask.copy(executionId = "another"))
            check(!above.take("Keep this draft", next.waiting.single()) { error("An unseen plan took the draft") })
            state = DeskState(asks = next)
        }
        compose.runOnIdle {
            check(!above.take("Still too early", state.asks.waiting.single()) { error("Too early") })
        }
        compose.mainClock.advanceTimeBy(600)
        compose.runOnIdle {
            check(above.take("Now", state.asks.waiting.single()) { check(it == Answer.Reject("Now")) })
        }
    }

    @Test
    fun aLongAskReplacesTheOpenListAndLeavesRoomForTheField() {
        above.isQueueOpen = true
        show(DeskState(asks = asks(LONG), send = waiting(8)))
        compose.onNodeWithText("8 queued messages").assertDoesNotExist()
        compose.onNodeWithText("message 1").assertDoesNotExist()
        assertAllIsInSight("Allow once")
        stage.screenshot("above-ask-and-open-list")

        compose.runOnIdle { above.isQueueOpen = false }
        assertAllIsInSight("Allow once")
        stage.screenshot("above-ask-and-list")
    }

    @Test
    fun whatIsHalfWrittenStaysWhileTheWorkspaceIsAskedAgain() {
        show(DeskState(asks = asks(FORM)))
        stage.input().performTextReplacement("half of it")
        // The phone comes back after a while. At first nobody knows what still waits.
        compose.runOnIdle { state = DeskState() }
        compose.waitForIdle()
        compose.runOnIdle { state = DeskState(asks = asks(FORM, isComplete = false)) }
        compose.onNodeWithText("half of it").assertIsDisplayed()

        compose.runOnIdle { state = DeskState(asks = AsksState(isComplete = true)) }
        compose.waitForIdle()
        compose.runOnIdle { state = DeskState(asks = asks(FORM)) }
        compose.onNodeWithText("half of it").assertDoesNotExist()
    }

    @Test
    fun theButtonOfACardThatIsBusyIsOff() {
        val failed = Trouble.StoppedWorking("turn", "The disk is full.", listOf(Trouble.Action.TryAgain))
        show(DeskState(trouble = failed))
        stage.screenshot("above-trouble")
        compose.runOnIdle { state = DeskState(trouble = failed, doing = Trouble.Action.TryAgain) }
        compose.onNodeWithText("Try again").assertIsNotEnabled()
    }

    private object Nothing : AboveActions {
        override fun answer(
            waiting: WaitingAsk,
            answer: Answer,
        ) = Unit

        override fun answerAgain(waiting: WaitingAsk) = Unit

        override fun act(
            trouble: Trouble,
            action: Trouble.Action,
        ) = Unit

        override fun checkStop() = Unit

        override fun saveAgain() = Unit

        override fun write(words: String?) = false

        override fun stopWriting() = Unit

        override fun open(askId: String) = Unit

        override fun openPage(address: String) = Unit

        override fun sendNow(id: String) = Unit

        override fun edit(id: String) = Unit

        override fun copy(text: String) = Unit

        override fun delete(id: String) = Unit

        override fun move(
            id: String,
            before: String?,
        ) = Unit

        override fun resume() = Unit

        override fun retry(id: String) = Unit

        override fun check(id: String) = Unit

        override fun chooseAgent(id: String) = Unit
    }

    private companion object {
        val NOW: Instant = Instant.parse("2026-12-27T10:00:00Z")
        val CLAUDE = ServerValue.Known(AgentId.Claude)

        val LONG =
            Approval(
                id = "ask",
                chatId = "chat",
                agent = CLAUDE,
                executionId = "run",
                title = null,
                action = Approval.Action.Command(List(40) { "echo $it" }.joinToString("\n"), null, null),
                extras = emptyList(),
                choices = listOf(Approval.Choice("once", "Allow once", ServerValue.Known(Approval.Kind.Once), false)),
                deny = Approval.Choice("deny", "Deny", ServerValue.Known(Approval.Kind.Deny), false),
                isExplicit = false,
            )

        val FORM =
            Form(
                id = "form",
                chatId = "chat",
                agent = CLAUDE,
                executionId = "run",
                server = "Linear",
                host = null,
                message = null,
                fields =
                    listOf(
                        Form.Field("title", "Title", null, isRequired = true, Form.Input.Text(null, false, true)),
                    ),
                stopsAt = null,
            )

        fun asks(
            ask: build.zeros.core.asks.Ask,
            isComplete: Boolean = true,
        ) = AsksState(listOf(WaitingAsk(ask, Delivery.Waiting, NOW)), isComplete = isComplete)

        fun waiting(count: Int) =
            SendState(
                isReady = true,
                rows =
                    List(count) {
                        val content = MessageContent("message ${it + 1}")
                        val message = QueuedMessage("${it + 1}", content, SendOptions(AgentId.Claude), createdAt = 0)
                        QueueRow(message, WaitReason.Agent, isOnServer = false)
                    },
            )
    }
}
