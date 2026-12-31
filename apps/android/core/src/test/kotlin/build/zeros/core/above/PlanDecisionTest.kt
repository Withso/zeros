package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.WorkspaceState
import build.zeros.core.above.DeskPhone.Companion.codexPlan
import build.zeros.core.above.DeskPhone.Companion.parkedPlan
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Frames
import build.zeros.core.asks.words
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.live.text
import build.zeros.core.send.FakePrompts
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptState
import build.zeros.core.send.SendOptions
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.TroubledChat
import kotlinx.coroutines.CompletableDeferred
import java.net.UnknownHostException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val PLAN = "permission:2b7e"

/** The answers that the live link can't carry, from the tap to the server, whatever happens in between. */
class PlanDecisionTest {
    private fun DeskPhone.parks() {
        start()
        live(LiveState.Idle)
        shows {
            prompt("u1")
            parkedPlan()
        }
    }

    @Test
    fun aRefusedDecisionKeepsItsNoteOnlyInTheQueueWhenAnotherTurnStarts() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.front.delivery)
            phone.shows {
                prompt("u1")
                parkedPlan()
                prompt("another")
            }
            phone.pass()
            assertTrue(screen.asks.isEmpty())
            val queued =
                screen.desk.sender.state.value.decisions
                    .single()
            assertEquals("Keep the tests", queued.decision.words)
            assertTrue(screen.events.filterIsInstance<DeskEvent.Returned>().isEmpty())
        }

    @Test
    fun aLivePlanCannotRetryARefusedDecisionForAnEarlierPlan() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.connects()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            val old = screen.front
            assertIs<Delivery.NotDelivered>(old.delivery)
            phone.says(Frames.plan())
            phone.pass()
            assertEquals("exec-1", screen.front.ask.executionId)
            assertEquals(Delivery.Waiting, screen.front.delivery)
            screen.desk.retry(PLAN, old)
            phone.pass()
            assertTrue(
                screen.desk.sender.state.value.decisions
                    .single()
                    .isStuck,
            )
            assertTrue(screen.events.filterIsInstance<DeskEvent.Returned>().isEmpty())
        }

    @Test
    fun aNoteThatCouldNotBeSavedSurvivesRestart() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.savedSends.isFull = true
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.front.delivery)
            phone.savedSends.isFull = false
            phone.parks()
            val again = phone.opens()
            phone.pass()
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), again.events)
            assertTrue(
                again.desk.sender.state.value.decisions
                    .isEmpty(),
            )
            phone.parks()
            assertTrue(phone.opens().events.isEmpty())
        }

    @Test
    fun aFailedSaveAfterReplacementStillReturnsTheNote() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.connects()
            phone.savedSends.time = { 4.seconds }
            phone.savedSends.isFull = true
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertIs<Delivery.Answering>(screen.front.delivery)
            phone.says(Frames.plan())
            phone.pass()
            assertEquals("exec-1", screen.front.ask.executionId)
            assertTrue(screen.events.isEmpty())
            phone.pass(10.seconds)
            assertTrue(
                screen.desk.sender.state.value.decisions
                    .isEmpty(),
            )
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), screen.events)
        }

    @Test
    fun aFailedSaveReturnsTheNoteWhenTheRequestIsReplaced() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.connects()
            phone.savedSends.isFull = true
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.front.delivery)
            assertTrue(
                screen.desk.sender.state.value.decisions
                    .isEmpty(),
            )
            phone.says(Frames.plan())
            phone.pass()
            assertEquals("exec-1", screen.front.ask.executionId)
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), screen.events)
        }

    private val DeskPhone.sent: List<FakePrompts.Item> get() = chat.prompts.items
    private val FakePrompts.Item.mode get() = request.text("mode")
    private val DeskPhone.Screen.front get() = asks.single()

    @Test
    fun `restoring an accepted prompt offline keeps its decision until history catches up`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()
            val decision = phone.sent.single()
            phone.chat.prompts.begin(decision.text)
            screen.desk.sender.readEnds()
            phone.pass()
            assertTrue(screen.asks.isEmpty())
            phone.hasNetwork.value = false
            phone.start()
            phone.live(LiveState.Working)
            val again = phone.opens()
            phone.pass()
            assertEquals(PLAN, again.state.planResults[PLAN]?.pendingAskId)
            assertTrue(again.states.all { it.asks.cards.isEmpty() })
        }

    @Test
    fun `a completed parked review survives reconnect and another visit before history catches up`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.connects()
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()
            val decision = phone.sent.single()
            phone.chat.prompts.begin(decision.text)
            phone.chat.prompts.end(decision.text)
            phone.pass(2.minutes)
            phone.machine.socket.end(java.io.IOException())
            phone.pass(2.seconds)
            phone.connects()
            assertTrue(
                screen.state.asks.cards
                    .isEmpty(),
            )
            screen.leaves()
            phone.pass(2.minutes)
            val again = phone.opens()
            assertTrue(again.states.all { it.asks.cards.isEmpty() })
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass()
            assertEquals(listOf("Approved the plan"), phone.chat.prompts.texts)
        }

    @Test
    fun `once history showed the answer taking it back really reopens the plan`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            val plan: TroubledChat.() -> Unit = {
                prompt("u1", agent = "codex")
                codexPlan()
            }
            phone.shows(build = plan)
            val screen = phone.opens()
            screen.desk.answer("plan:c1", Answer.Approve())
            phone.pass()
            val message = phone.sent.single()
            phone.chat.prompts.end(message.text)
            phone.pass(2.minutes)
            assertTrue(
                screen.state.asks.cards
                    .isEmpty(),
            )
            phone.shows {
                plan()
                prompt(message.id, agent = "codex")
            }
            phone.pass()
            assertTrue(
                screen.state.asks.cards
                    .isEmpty(),
            )
            phone.shows(build = plan)
            phone.pass()
            assertEquals("plan:c1", screen.front.ask.id)
            assertEquals(Delivery.Waiting, screen.front.delivery)
        }

    @Test
    fun `a rejection with words cannot be sent again after restarting with old history`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            phone.shows {
                prompt("u1", agent = "codex")
                codexPlan()
            }
            val screen = phone.opens()
            screen.desk.answer("plan:c1", Answer.Reject("Smaller"))
            phone.pass()
            phone.chat.prompts.end("Smaller")
            phone.pass(2.minutes)
            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            again.desk.answer("plan:c1", Answer.Approve())
            phone.pass()
            assertEquals(listOf("Smaller"), phone.chat.prompts.texts)
            assertTrue(again.states.all { it.asks.cards.isEmpty() })
            assertEquals(false, again.state.planResults["c1"]?.approved)
        }

    @Test
    fun `a yes goes as the decision, and its note after the server took it`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            assertEquals(PLAN, screen.front.ask.id)
            val answer = CompletableDeferred<Unit>()
            phone.chat.prompts.holdAfter = answer
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertEquals(Delivery.Answering(Answer.Approve("Keep the tests")), screen.front.delivery)
            assertEquals(listOf("Approved the plan"), phone.chat.prompts.texts)

            answer.complete(Unit)
            phone.pass()
            val (decision, note) = phone.sent
            assertEquals("""{"id":"2b7e","decision":"approve"}""", decision.request["planReview"].toString())
            assertEquals("prompt", decision.mode)
            assertEquals(listOf(null, null), listOf(decision.request["model"], decision.request["permissionMode"]))
            assertEquals("Keep the tests", note.text)
            assertEquals("steer", note.mode)
            assertEquals("bypass", note.request.text("permissionMode"))
            assertEquals("claude-opus-5-6", note.request.text("model"))
            assertNull(note.request["planReview"])
            phone.pass(5.minutes)
            assertEquals(2, phone.sent.size)
        }

    @Test
    fun `a no without words says only that`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            screen.desk.answer(PLAN, Answer.Reject())
            phone.pass()
            assertEquals(
                """{"id":"2b7e","decision":"reject"}""",
                phone.sent
                    .single()
                    .request["planReview"]
                    .toString(),
            )
        }

    @Test
    fun `a no with words is the next message, and the agent plans again`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens(options = { SendOptions(AgentId.Claude, "claude-sonnet-5", "high") })
            screen.desk.answer(PLAN, Answer.Reject("Smaller"))
            phone.pass()
            val message = phone.sent.single()
            assertEquals("Smaller", message.text)
            assertEquals("plan", message.request.text("permissionMode"))
            assertEquals("claude-sonnet-5" to "high", message.request.text("model") to message.request.text("effort"))
            assertNull(message.request["planReview"])
            assertNull(message.mode)
        }

    @Test
    fun `a plan of Codex is approved with a message that lets it work`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            phone.shows {
                prompt("u1", agent = "codex")
                codexPlan()
            }
            val screen = phone.opens()
            screen.desk.answer("plan:c1", Answer.Approve("Keep the tests"))
            phone.pass()
            val message = phone.sent.single()
            assertEquals("Implement the approved plan.\n\nKeep the tests", message.text)
            assertEquals("codex" to "bypass", message.request.text("agentId") to message.request.text("permissionMode"))
            assertEquals(Delivery.Answering(Answer.Approve("Keep the tests")), screen.front.delivery)
        }

    @Test
    fun `an answer goes before what waits, and its card stands for it in the queue`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Before(UnknownHostException())
            phone.hasNetwork.value = false
            screen.desk.sender.send(MessageContent("Later"), SendOptions(AgentId.Claude))
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()
            assertEquals(
                listOf("Later"),
                screen.state.send.rows
                    .map { it.message.content.text },
            )
            assertEquals(Delivery.Answering(Answer.Approve()), screen.front.delivery)
            phone.chat.prompts.faults
                .clear()
            phone.hasNetwork.value = true
            phone.pass()
            assertEquals(
                "Approved the plan",
                phone.chat.prompts.texts
                    .first(),
            )
        }

    @Test
    fun `an app that was closed between the decision and its note sends the note without a screen`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            // The server has it, and the app ends before it hears that.
            phone.chat.prompts.holdAfter = CompletableDeferred()
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertEquals(listOf("Approved the plan"), phone.chat.prompts.texts)

            phone.chat.prompts.holdAfter = null
            phone.start()
            phone.live(LiveState.Working)
            phone.pass(10.seconds)
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
            assertEquals("steer", phone.sent.last().mode)
            assertEquals(
                "claude-opus-5-6",
                phone.sent
                    .last()
                    .request
                    .text("model"),
            )
        }

    @Test
    fun `a note that went isn't sent again by any later start`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            phone.live(LiveState.Working)
            phone.chat.prompts.begin("Approved the plan")
            phone.chat.prompts.end("Keep the tests")
            phone.pass(1.minutes)
            repeat(3) {
                phone.start()
                phone.live(LiveState.Working)
                phone.opens()
                phone.pass(1.minutes)
            }
            assertEquals(2, phone.sent.size)
        }

    @Test
    fun `the note goes also when the session shows the decision before its answer is here`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.holdAfter = CompletableDeferred()
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            val decision = phone.sent.single()
            phone.chat.prompts.holdAfter = null
            phone.start()
            phone.shows {
                prompt("u1")
                parkedPlan(""""status":"completed"""")
                prompt(decision.id, status = "running")
            }
            phone.live(LiveState.Working)
            val again = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
            assertEquals(emptyList(), again.asks)
        }

    @Test
    fun `an app that was closed before the decision left sends it, and its card says so`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.hasNetwork.value = false
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertEquals(emptyList(), phone.sent)

            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass()
            assertEquals(Delivery.Answering(Answer.Approve("Keep the tests")), again.front.delivery)
            // It has its answer.
            again.desk.answer(PLAN, Answer.Reject())
            phone.hasNetwork.value = true
            phone.pass(10.seconds)
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `the note goes also when only the session tells that the decision arrived`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            val answer = CompletableDeferred<Unit>()
            phone.chat.prompts.holdAfter = answer
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            phone.shows {
                prompt("u1")
                parkedPlan(""""status":"completed"""")
                prompt(phone.sent.single().id, status = "running")
            }
            phone.live(LiveState.Working)
            answer.complete(Unit)
            phone.pass()
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `a decision that the session shows before the phone read its queue keeps its note`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.holdAfter = CompletableDeferred()
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            val decision = phone.sent.single()

            val reading = CompletableDeferred<Unit>()
            phone.chat.prompts.holdAfter = null
            phone.disk.hold = reading
            phone.disk.isInstant = true
            phone.start()
            phone.shows { prompt(decision.id, status = "running") }
            phone.live(LiveState.Working)
            phone.opens()
            phone.pass()
            reading.complete(Unit)
            phone.pass(10.seconds)
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `an answer from an earlier start counts, and once it is refused another one can be given`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.hasNetwork.value = false
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()

            val reading = CompletableDeferred<Unit>()
            phone.disk.hold = reading
            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            // Nothing tells the person yet that there is one.
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass()
            reading.complete(Unit)
            phone.pass()
            assertEquals(Delivery.Answering(Answer.Approve()), again.front.delivery)
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass()

            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            phone.hasNetwork.value = true
            phone.pass(1.minutes)
            assertEquals(Delivery.NotDelivered(Answer.Approve()), again.front.delivery)
            assertEquals(emptyList(), phone.sent)
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass(1.minutes)
            assertEquals(listOf("Rejected the plan"), phone.chat.prompts.texts)
        }

    @Test
    fun `a card whose answer is on its way takes no other, and doesn't mind the tap`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.hasNetwork.value = false
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()
            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass()
            again.desk.answer(PLAN, Answer.ImplementInNewChat)
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass()
            assertEquals(emptyList(), again.events)
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            phone.hasNetwork.value = true
            phone.pass(1.minutes)
            again.desk.answer(PLAN, Answer.Reject())
            phone.pass(1.minutes)
            assertEquals(listOf("Rejected the plan"), phone.chat.prompts.texts)
        }

    @Test
    fun `a decision that is refused can be tried again, and its note never goes without it`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertEquals(Delivery.NotDelivered(Answer.Approve("Keep the tests")), screen.front.delivery)
            assertEquals(emptyList(), screen.state.send.rows)

            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.retry(PLAN)
            phone.pass()
            assertIs<Delivery.NotDelivered>(screen.front.delivery)
            assertEquals(emptyList(), phone.sent)

            screen.desk.retry(PLAN)
            phone.pass()
            assertIs<Delivery.Answering>(screen.front.delivery)
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `another answer takes the place of one that was refused`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            screen.desk.answer(PLAN, Answer.Reject())
            phone.pass(1.minutes)
            assertEquals(listOf("Rejected the plan"), phone.chat.prompts.texts)
            assertEquals(Delivery.Answering(Answer.Reject()), screen.front.delivery)
            assertNull(screen.state.send.deleted)
        }

    @Test
    fun `words for the first answer come back when another one takes its place, once`() {
        for (isRestarted in listOf(true, false)) {
            desk { phone ->
                phone.parks()
                var screen = phone.opens()
                phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
                screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
                phone.pass()
                if (isRestarted) {
                    phone.start()
                    phone.live(LiveState.Idle)
                    screen = phone.opens()
                    phone.pass()
                }
                screen.desk.answer(PLAN, Answer.Reject("Two steps"))
                phone.pass(1.minutes)
                assertEquals(
                    listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)),
                    screen.events,
                    "$isRestarted",
                )
            }
        }
    }

    @Test
    fun `the same words for another answer go with it`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            screen.desk.answer(PLAN, Answer.Reject("Keep the tests"))
            phone.pass(1.minutes)
            assertEquals(emptyList(), screen.events)
        }

    @Test
    fun `a refused decision is still there after a restart, and both ways out work`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()

            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass()
            assertEquals(Delivery.NotDelivered(Answer.Approve("Keep the tests")), again.front.delivery)
            again.desk.retry(PLAN)
            phone.pass()
            assertEquals(listOf("Approved the plan", "Keep the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `an answer that the phone couldn't save can be given again`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.savedSends.isFull = true
            screen.desk.answer(PLAN, Answer.Approve())
            phone.pass()
            assertEquals(Delivery.NotDelivered(Answer.Approve()), screen.front.delivery)
            assertEquals(emptyList(), phone.sent)
            phone.savedSends.isFull = false
            screen.desk.retry(PLAN)
            phone.pass()
            assertEquals(listOf("Approved the plan"), phone.chat.prompts.texts)
        }

    @Test
    fun `words of an answer that the phone couldn't save come back once the person is away`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.savedSends.isFull = true
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            assertEquals(emptyList(), screen.events)
            screen.leaves()
            phone.pass(5.minutes)
            val later = phone.opens()
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), later.events)
            assertEquals(Delivery.Waiting, later.front.delivery)
        }

    @Test
    fun `an answer that the queue has stays there while the person is away`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            phone.chat.prompts.faults += FakePrompts.Fault.Answer(400)
            screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
            phone.pass()
            screen.leaves()
            phone.pass(5.minutes)
            val later = phone.opens()
            assertEquals(emptyList(), later.events)
            assertEquals(Delivery.NotDelivered(Answer.Approve("Keep the tests")), later.front.delivery)
            // Only the queue has the words now.
            later.desk.answer(PLAN, Answer.Reject("Two steps"))
            phone.pass(1.minutes)
            assertEquals(listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false)), later.events)
        }

    @Test
    fun `an answer goes also when the queue was read only after the person left`() {
        for (isFull in listOf(false, true)) {
            desk { phone ->
                phone.parks()
                val queue = CompletableDeferred<Unit>()
                phone.disk.hold = queue
                phone.start()
                phone.live(LiveState.Idle)
                val screen = phone.opens()
                screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
                phone.pass()
                screen.leaves()
                phone.pass(5.minutes)
                assertEquals(emptyList(), phone.sent)
                phone.savedSends.isFull = isFull
                queue.complete(Unit)
                phone.pass()
                val returned = listOf<DeskEvent>(DeskEvent.Returned("Keep the tests", hadFiles = false))
                assertEquals(if (isFull) returned else emptyList(), phone.opens().events)
                assertEquals(
                    if (isFull) emptyList() else listOf("Approved the plan", "Keep the tests"),
                    phone.sent.map { it.text },
                )
            }
        }
    }

    @Test
    fun `two taps send one answer`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            screen.desk.answer(PLAN, Answer.Approve())
            screen.desk.answer(PLAN, Answer.Reject())
            phone.pass(1.minutes)
            assertEquals(listOf("Approved the plan"), phone.chat.prompts.texts)
        }

    @Test
    fun `a workspace that didn't start for it gives the card back, and then both go again`() =
        desk { phone ->
            val screen = phone.failsToStart()
            assertIs<Delivery.NotDelivered>(screen.front.delivery)
            assertEquals(
                listOf("Keep the tests"),
                screen.state.send.rows
                    .map { it.message.content.text },
            )
            phone.chat.prompts.workspaceState = WorkspaceState.Running
            screen.desk.retry(PLAN)
            phone.pass()
            assertEquals(3, phone.sent.size)
            assertIs<Delivery.Answering>(screen.front.delivery)
            phone.chat.prompts.begin("Approved the plan")
            phone.chat.prompts.end("Approved the plan")
            phone.pass(2.minutes)
            assertEquals(
                listOf("Approved the plan", "Keep the tests"),
                phone.chat.prompts.texts
                    .drop(2),
            )
        }

    @Test
    fun `another answer after that takes the note away as well`() =
        desk { phone ->
            val screen = phone.failsToStart()
            phone.chat.prompts.workspaceState = WorkspaceState.Running
            phone.changes(WorkspaceState.Running)
            screen.desk.answer(PLAN, Answer.Reject())
            phone.pass(1.minutes)
            assertEquals(
                listOf("Rejected the plan"),
                phone.chat.prompts.texts
                    .drop(2),
            )
            assertEquals(emptyList(), screen.state.send.rows)
        }

    /** A yes with a note went to a workspace that sleeps, and that fails to wake. */
    private fun DeskPhone.failsToStart(): DeskPhone.Screen {
        parks()
        changes(WorkspaceState.Stopped)
        chat.prompts.workspaceState = WorkspaceState.Stopped
        val screen = opens()
        screen.desk.answer(PLAN, Answer.Approve("Keep the tests"))
        pass()
        assertIs<Delivery.Answering>(screen.front.delivery)
        assertEquals(listOf("Approved the plan", "Keep the tests"), chat.prompts.texts)
        chat.prompts.failStart()
        changes(WorkspaceState.Failed)
        pass(3.minutes)
        return screen
    }

    @Test
    fun `a plan goes to a new session with what this one runs with`() =
        desk { phone ->
            phone.parks()
            val screen = phone.opens()
            screen.desk.answer(PLAN, Answer.ImplementInNewChat)
            phone.pass()
            val event = assertIs<DeskEvent.NewChat>(screen.events.single())
            assertEquals("# Add the change" to "plan.md", event.content.plan to event.content.fileName)
            assertEquals(SendOptions(AgentId.Claude, "claude-opus-5-6"), event.options)
            assertEquals(Delivery.Waiting, screen.front.delivery)
            assertTrue("Add the change" !in event.toString())
        }

    @Test
    fun `a plan that was put aside stays so after a restart`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            val build: TroubledChat.() -> Unit = {
                prompt("u1", agent = "codex")
                codexPlan()
            }
            phone.shows(build = build)
            val screen = phone.opens()
            screen.desk.answer("plan:c1", Answer.Reject())
            phone.pass()
            assertEquals(emptyList(), screen.asks)
            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass(10.seconds)
            assertTrue(again.states.all { it.asks.waiting.isEmpty() })
            assertEquals(setOf("plan:c1"), again.state.asks.hiddenPlans)

            // Nothing is kept for a workspace that the account can't see any more.
            phone.home.notice(LiveNotice.WorkspaceRemoved(phone.workspaceId))
            phone.pass()
            phone.start()
            phone.live(LiveState.Idle)
            assertEquals(1, phone.opens().asks.size)
        }

    @Test
    fun `a decision whose turn failed goes again as plain words`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            phone.shows {
                prompt("u1", agent = "codex")
                codexPlan()
            }
            val screen = phone.opens()
            screen.desk.answer("plan:c1", Answer.Approve())
            phone.pass()
            val first = phone.sent.single()
            phone.chat.prompts.begin(first.text)
            phone.chat.prompts.end(first.text, PromptState.Failed)
            phone.shows {
                prompt("u1", agent = "codex")
                codexPlan()
                prompt(first.id, status = "failed", agent = "codex")
                failure(first.id)
            }
            phone.pass(1.minutes)
            screen.desk.act(assertNotNull(screen.trouble), Trouble.Action.TryAgain)
            phone.pass()
            assertEquals(listOf(first.text, first.text), phone.chat.prompts.texts)
            val content =
                screen.state.send.outgoing
                    .single()
                    .content
            assertNull(content.draft)
        }

    @Test
    fun `a mark in a message never shows the person's words, and a broken one is none`() {
        val decision =
            Decision("1", PLAN, isApproved = true, "secret", Decision.Note("2", "secret", SendOptions(AgentId.Claude)))
        assertTrue("secret" !in decision.toString() && "secret" !in decision.note.toString())
        val content = decision.mark(MessageContent("Approved the plan"))
        assertEquals(decision, Decision.of(content))
        assertEquals("secret", decision.answer.words)
        for (draft in listOf(null, "", "{}", "decision:", "decision:{}", "decision:[1]", "x" + content.draft)) {
            assertNull(Decision.of(content.copy(draft = draft)))
        }
    }
}
