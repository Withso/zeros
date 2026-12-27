package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.asks.AskPhone.Companion.MOMENT
import build.zeros.core.asks.FakeLink.Fault
import build.zeros.core.link.LinkState
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val PLAN = "permission:2b7e"
private const val PARKED = """"status":"pending","rawOutput":{"zerosPlanReview":"2b7e"}"""

/** Plans, and what else waits in the transcript alone. */
class PlanSessionTest {
    private fun row(state: String) =
        """{"kind":"tool","toolCallId":"plan-2b7e","title":"ExitPlanMode","toolKind":"switch_mode",
        "rawInput":{"plan":"# Add the change"},$state}"""

    private fun codex(
        text: String = "# Codex",
        more: String = "",
    ) = """{"kind":"text","role":"agent","text":"$text","codexPlanReady":true$more}"""

    private fun local(status: String = "in_progress") =
        """{"kind":"tool","toolCallId":"r1","title":"mcp__zeros_workspace__RunLocalCommand","status":"$status",
        "rawInput":{"command":"xcrun simctl list","reason":"See the devices","device":"Studio"}}"""

    private suspend fun TestScope.live(): AskPhone {
        val phone = AskPhone(this).also { it.link.opens() }
        phone.link.asks(Frames.plan())
        phone.says("u1", "Plan it")
        phone.pass()
        return phone
    }

    private suspend fun TestScope.parked(): AskPhone {
        val phone = live()
        phone.link.ends("2b7e", PARKED)
        phone.pass(MOMENT)
        phone.writes("p1", row(PARKED))
        return phone
    }

    private val AskPhone.plan get() = assertIs<Plan>(front.ask)

    @Test
    fun `a yes with words sends them after it`() =
        runTest {
            val phone = live()
            phone.answer(Answer.Approve("Keep the tests"))
            assertEquals(emptyList(), phone.followUps)
            phone.pass(1.seconds)
            assertEquals(
                listOf("""{"outcome":{"outcome":"selected","optionId":"allow_once"}}"""),
                phone.link.taken,
            )
            val note = FollowUp.Message("id-1", PLAN, "Keep the tests", FollowUp.Mode.FullAccess, joinsTurn = true)
            assertEquals(listOf<FollowUp>(note), phone.followUps)
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `a no with words sends them after it, once`() =
        runTest {
            val phone = live()
            phone.link.fault = Fault.CutOff
            phone.answer(Answer.Reject("Smaller"))
            phone.pass(11.seconds)
            assertEquals(emptyList(), phone.followUps)
            phone.retry()
            phone.pass(1.seconds)
            assertEquals("Smaller", assertIs<FollowUp.Message>(phone.followUps.single()).text)
        }

    @Test
    fun `a plan Claude stops waiting for stays the same card`() =
        runTest {
            val phone = live()
            val since = phone.front.shownAt
            phone.link.ends("2b7e", PARKED)
            phone.pass(MOMENT)
            assertEquals(PLAN to Plan.Source.Parked, phone.plan.id to phone.plan.source)
            // The transcript can come later than the link.
            phone.writes("p1", row(""""status":"pending""""))
            assertEquals(listOf(PLAN), phone.ids)
            phone.writes("p1", row(PARKED))
            assertEquals(listOf(PLAN), phone.ids)
            assertEquals(since, phone.front.shownAt)
            assertNull(phone.notice)
            assertNull(phone.plan.executionId)
        }

    @Test
    fun `a parked plan is decided by a message of the caller`() =
        runTest {
            val phone = parked()
            phone.answer(Answer.Approve())
            phone.answer(Answer.Reject())
            assertEquals(emptyList(), phone.link.sent)
            val review = FollowUp.PlanReview("id-1", PLAN, "2b7e", isApproved = true, "Approved the plan", note = null)
            assertEquals(listOf<FollowUp>(review), phone.followUps)
            assertEquals(Delivery.Answering(Answer.Approve()), phone.front.delivery)
            // The transcript shows that it counted.
            phone.writes("p1", row(""""status":"completed""""))
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `a decision that didn't go out is given out again as the same`() =
        runTest {
            val phone = parked()
            phone.answer(Answer.Approve("Keep the tests"))
            phone.undelivered("another")
            assertIs<Delivery.Answering>(phone.front.delivery)
            phone.undelivered(phone.followUps.single().id)
            assertEquals(Delivery.NotDelivered(Answer.Approve("Keep the tests")), phone.front.delivery)
            phone.retry()
            assertEquals(2, phone.followUps.size)
            assertEquals(phone.followUps.first(), phone.followUps.last())
            phone.undelivered(phone.followUps.last().id)
            phone.answer(Answer.Reject())
            assertEquals(false, assertIs<FollowUp.PlanReview>(phone.followUps.last()).isApproved)
        }

    @Test
    fun `an answer that comes when Claude just stopped waiting is kept for the parked plan`() =
        runTest {
            val phone = live()
            phone.answer(Answer.Approve())
            phone.link.ends("2b7e", PARKED)
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(Answer.Approve()), phone.front.delivery)
            assertNull(phone.notice)
            phone.retry()
            assertEquals(true, assertIs<FollowUp.PlanReview>(phone.followUps.single()).isApproved)
        }

    @Test
    fun `an answer that is tapped as Claude stops waiting never goes to nobody`() =
        runTest {
            val phone = live()
            phone.session.answer(PLAN, Answer.Approve())
            phone.link.ends("2b7e", PARKED)
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(Answer.Approve()), phone.front.delivery)
            assertEquals(emptyList(), phone.link.sent)
            phone.retry()
            assertEquals(1, phone.followUps.size)
        }

    @Test
    fun `words of an answer that didn't arrive come back when another one goes`() =
        runTest {
            val phone = live()
            phone.link.fault = FakeLink.Fault.Invalid
            phone.answer(Answer.Reject("Two steps"))
            phone.pass(1.seconds)
            assertEquals(Delivery.NotDelivered(Answer.Reject("Two steps")), phone.front.delivery)
            phone.answer(Answer.Approve())
            assertEquals(listOf("Two steps"), phone.returned)
        }

    @Test
    fun `another decision that is held back when Claude stops waiting`() =
        runTest {
            val phone = live()
            phone.link.fault = Fault.Lost
            phone.answer(Answer.Approve())
            phone.pass(11.seconds)
            phone.answer(Answer.Reject())
            phone.link.ends("2b7e", PARKED)
            phone.pass(MOMENT)
            assertEquals(Delivery.NotDelivered(Answer.Reject()), phone.front.delivery)
            assertEquals(1, phone.link.sent.size)
        }

    @Test
    fun `a parked plan that the transcript never shows goes with the next message`() =
        runTest {
            val phone = live()
            phone.link.ends("2b7e", PARKED)
            phone.pass(MOMENT)
            phone.says("u2", "Something else")
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `a plan that was kept while the phone was away or the workspace slept`() =
        runTest {
            val phone = live()
            phone.link.state.value = LinkState.Asleep
            phone.link.ends("2b7e", isHeard = false)
            phone.pass(1.seconds)
            assertNull(phone.notice, "the plan may have been kept")
            phone.writes("p1", row(PARKED))
            assertEquals(Plan.Source.Parked, phone.plan.source)
            phone.answer(Answer.Reject())
            assertEquals(false, assertIs<FollowUp.PlanReview>(phone.followUps.single()).isApproved)
        }

    @Test
    fun `a newer message takes the place of a parked plan`() =
        runTest {
            val phone = parked()
            phone.says("u2", "Something else")
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `an older workspace can't decide a parked plan`() =
        runTest {
            val phone = parked()
            phone.link.tell(json("""{"type":"ENGINE_READY","capabilities":["answer-receipts-v1"]}"""))
            assertTrue(!phone.plan.canApprove && !phone.plan.canReject)
            phone.answer(Answer.Approve())
            assertEquals(emptyList(), phone.followUps)
            phone.answer(Answer.Reject("Smaller"))
            assertEquals("Smaller", assertIs<FollowUp.Message>(phone.followUps.single()).text)
            phone.link.tell(json("""{"type":"ENGINE_READY","capabilities":["plan-review-v1"]}"""))
            assertTrue(phone.plan.canApprove && phone.plan.canReject)
        }

    @Test
    fun `a plan in a new session leaves its card`() =
        runTest {
            val phone = live()
            phone.answer(Answer.ImplementInNewChat)
            assertEquals("# Add the change", assertIs<FollowUp.NewChat>(phone.followUps.single()).plan)
            assertEquals(Delivery.Waiting, phone.front.delivery)
            assertEquals(emptyList(), phone.link.sent)
        }

    @Test
    fun `the plan of Codex is put aside on this phone alone`() =
        runTest {
            val phone = AskPhone(this)
            phone.says("u1", "Plan it")
            phone.writes("m1", codex(), kind = "text")
            assertEquals("plan:m1" to Plan.Source.Codex, phone.plan.id to phone.plan.source)
            phone.answer(Answer.Reject())
            assertEquals(emptyList(), phone.waiting)
            assertEquals(emptyList(), phone.followUps)
            assertEquals(setOf("plan:m1"), phone.state.hiddenPlans)
            phone.writes("m1", codex("# Codex, longer"), kind = "text")
            assertEquals(emptyList(), phone.waiting)

            val later = AskPhone(this, hiddenPlans = phone.state.hiddenPlans)
            later.writes("m1", codex(), kind = "text")
            assertEquals(emptyList(), later.waiting)
            later.writes("m2", codex("# Another"), kind = "text")
            assertEquals("# Another", later.plan.text)
        }

    @Test
    fun `the plan of Codex goes with the message that decides it`() =
        runTest {
            val phone = AskPhone(this)
            phone.writes("m1", codex(), kind = "text")
            phone.answer(Answer.Approve("Keep the tests"))
            val text = "Implement the approved plan.\n\nKeep the tests"
            assertEquals(text, assertIs<FollowUp.Message>(phone.followUps.single()).text)
            phone.says("u2", "Implement the approved plan.")
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `a plan that was taken back or belongs to a helper isn't one`() =
        runTest {
            val phone = AskPhone(this)
            phone.writes("m1", codex(more = ""","retracted":true"""), kind = "text")
            phone.writes("m2", codex(more = ""","parentToolId":"t1""""), kind = "text")
            phone.writes("m3", codex(text = " "), kind = "text")
            assertEquals(emptyList(), phone.waiting)
        }

    @Test
    fun `a command for a computer of the person is shown for as long as anyone asks`() =
        runTest {
            val phone = AskPhone(this).also { it.link.opens() }
            phone.writes("r1", local())
            val ask = assertIs<OnlyOnMac>(phone.front.ask)
            assertEquals(
                listOf("xcrun simctl list", "See the devices", "Studio"),
                listOf(ask.command, ask.reason, ask.computer),
            )
            assertEquals(NOW.plusSeconds(120), ask.until)
            phone.answer(Answer.Dismiss)
            phone.pass(1.minutes)
            assertEquals(1, phone.waiting.size)
            phone.pass(61.seconds)
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `a command for a computer goes when it is done`() =
        runTest {
            val phone = AskPhone(this).also { it.link.opens() }
            phone.writes("r1", local())
            phone.writes("r1", local("completed"))
            assertEquals(emptyList(), phone.waiting)
            assertNull(phone.notice)
        }

    @Test
    fun `what an agent waits for on the link stands before what the transcript has`() =
        runTest {
            val phone = AskPhone(this).also { it.link.opens() }
            phone.writes("r1", local())
            phone.link.asks(Frames.claude("Bash", """{"command":"ls"}"""))
            phone.pass(1.seconds)
            assertEquals(listOf("permission:2b7e", "computer:r1"), phone.ids)
            assertEquals(null, phone.waiting.last().shownAt)
        }
}
