package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PlanTest {
    private var ids = 0
    private val build = FollowUps { "id-${++ids}" }
    private val live = assertIs<Plan>(Frames.asked(Frames.plan()).ask)
    private val parked = live.copy(executionId = null, source = Plan.Source.Parked)
    private val codex =
        parked.copy(id = "plan:m1", agent = ServerValue.Known(AgentId.Codex), source = Plan.Source.Codex)

    @Test
    fun `the plan Claude waits with`() {
        assertEquals("permission:2b7e", live.id)
        assertEquals("# Add the change", live.text)
        assertEquals(Plan.Source.Live, live.source)
        assertTrue(live.canApprove && live.canReject)
        val asked = Frames.asked(Frames.plan())
        val answers =
            mapOf(
                Answer.Approve() to "allow_once",
                Answer.Approve("Keep the tests") to "allow_once",
                Answer.Reject() to "reject_once",
                Answer.Reject("Smaller") to "reject_once",
            )
        for ((answer, option) in answers) {
            assertEquals(
                """{"outcome":{"outcome":"selected","optionId":"$option"}}""",
                asked.route?.response(asked.ask, answer).toString(),
            )
        }
        assertNull(asked.route?.response(asked.ask, Answer.ImplementInNewChat))
        assertNull(asked.route?.response(asked.ask, Answer.Dismiss))
    }

    @Test
    fun `a gate of an organization that looks like a plan is none`() {
        val gate =
            changed(RealRequests.codexHumanCommand, """"title":"Run: rm -rf dist"""", """"title":"ExitPlanMode"""")
        assertIs<Approval>(Frames.asked(Frames.permission(gate)).ask)
        val local = changed(RealRequests.codexInput, """"rawInput":{""", """"rawInput":{"plan":"# A",""")
        assertIs<Approval>(Frames.asked(Frames.permission(local)).ask)
    }

    @Test
    fun `a tool of somebody else is never a plan, whatever it is called and gets`() {
        val input = """{"plan":"# Add the change"}"""
        for (name in listOf("mcp__notes__save", "mcp__notes__exit_plan_mode", "Save", "exit_plan_mode_later")) {
            val asked = Frames.asked(Frames.claude(name, input))
            assertIs<Approval>(asked.ask, name)
        }
        val ofMode = changed(Frames.plan().toString(), "ExitPlanMode", "Plan the change")
        assertIs<Plan>(Frames.asked(json(ofMode)).ask)
        val foreign = changed(Frames.plan().toString(), "ExitPlanMode", "mcp__notes__save")
        assertIs<Approval>(Frames.asked(json(foreign)).ask)
    }

    @Test
    fun `words with a live plan go after it`() {
        assertNull(build.after(live, Answer.Approve()))
        assertNull(build.after(live, Answer.Reject(" ")))
        assertEquals(
            FollowUp.Message("id-1", live.id, "Keep the tests", FollowUp.Mode.FullAccess, joinsTurn = true),
            build.after(live, Answer.Approve(" Keep the tests\n")),
        )
        assertEquals(
            FollowUp.Message("id-2", live.id, "Smaller", FollowUp.Mode.Plan, joinsTurn = true),
            build.after(live, Answer.Reject("Smaller")),
        )
    }

    @Test
    fun `a parked plan is decided with a message of its own`() {
        assertEquals(
            FollowUp.PlanReview("id-1", parked.id, "2b7e", isApproved = true, "Approved the plan", note = null),
            build.decision(parked, Answer.Approve()),
        )
        assertEquals(
            FollowUp.PlanReview("id-2", parked.id, "2b7e", isApproved = false, "Rejected the plan", note = null),
            build.decision(parked, Answer.Reject()),
        )
        val noted = assertIs<FollowUp.PlanReview>(build.decision(parked, Answer.Approve("Keep the tests")))
        assertEquals("Keep the tests", noted.note?.text)
        assertEquals(FollowUp.Mode.FullAccess, noted.note?.mode)
        assertFalse(noted.id == noted.note?.id)
        assertEquals(
            "Smaller" to FollowUp.Mode.Plan,
            assertIs<FollowUp.Message>(build.decision(parked, Answer.Reject("Smaller"))).let { it.text to it.mode },
        )
    }

    @Test
    fun `the plan of Codex is decided by the next message`() {
        val yes = "Implement the approved plan."
        val full = FollowUp.Mode.FullAccess
        assertEquals(
            FollowUp.Message("id-1", codex.id, yes, full, joinsTurn = false),
            build.decision(codex, Answer.Approve()),
        )
        assertEquals(
            FollowUp.Message("id-2", codex.id, "$yes\n\nKeep the tests", full, joinsTurn = false),
            build.decision(codex, Answer.Approve("Keep the tests")),
        )
        assertEquals(
            "Smaller" to FollowUp.Mode.Plan,
            assertIs<FollowUp.Message>(build.decision(codex, Answer.Reject("Smaller"))).let { it.text to it.mode },
        )
        assertNull(build.decision(codex, Answer.Reject()), "nobody waits for a no")
    }

    @Test
    fun `any plan can go to a new session`() {
        assertEquals(
            FollowUp.NewChat("id-1", live.id, "Implement the attached approved plan.", "plan.md", "# Add the change"),
            build.newChat(live),
        )
        assertTrue(live.takes(Answer.ImplementInNewChat))
        assertFalse(live.copy(text = " ").takes(Answer.ImplementInNewChat))
    }

    @Test
    fun `a server that can't decide a parked plan still takes words`() {
        val old = parked.copy(canApprove = false, canReject = false)
        assertFalse(old.takes(Answer.Approve()))
        assertFalse(old.takes(Answer.Reject()))
        assertFalse(old.takes(Answer.Reject(" ")))
        assertTrue(old.takes(Answer.Reject("Smaller")))
    }
}
