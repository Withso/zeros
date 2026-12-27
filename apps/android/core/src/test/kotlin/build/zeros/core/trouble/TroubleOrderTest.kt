package build.zeros.core.trouble

import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceSetup
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.trouble.TroubledChat.Companion.ME
import build.zeros.core.trouble.TroubledChat.Companion.chat
import build.zeros.core.trouble.TroubledChat.Companion.end
import build.zeros.core.trouble.TroubledChat.Companion.provider
import build.zeros.core.trouble.TroubledChat.Companion.workspace
import kotlin.reflect.KClass
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

/** Which one shows when several are true, and when nothing does. */
class TroubleOrderTest {
    private val failed = chat { prompt("u7", "failed").answer().failure(cloud = provider("auth-required")) }.transcript
    private val facts = TroubleFacts(ME, failed, LiveState.Idle, workspace())

    private fun kind(facts: TroubleFacts): KClass<out Trouble>? = trouble(facts)?.let { it::class }

    private fun facts(
        live: LiveState? = LiveState.Idle,
        vararg ends: TurnEnd,
        build: TroubledChat.() -> Unit,
    ) = facts.copy(transcript = chat(build).transcript, live = live, ends = ends.toList())

    @Test
    fun `the workspace comes before the turn`() {
        val lost = LostWork(ServerValue.Known(LostWork.Restored.Nothing), "2026-12-24T18:20:00.000Z")
        val setup = WorkspaceSetup("failed", 1, null)
        val broken = workspace(WorkspaceState.Failed) { copy(setup = setup) }
        var all = facts.copy(workspace = broken, lostWork = lost, isCloudOff = true)
        assertEquals(Trouble.CloudIsOff::class, kind(all))
        all = all.copy(isCloudOff = false)
        assertEquals(Trouble.DidNotStart::class, kind(all))
        all = all.copy(workspace = workspace { copy(setup = setup) })
        assertEquals(Trouble.WorkLost::class, kind(all))
        all = all.copy(dismissed = setOf(assertIs<Trouble.WorkLost>(trouble(all)).key))
        assertEquals(Trouble.SetupFailed::class, kind(all))
        all = all.copy(dismissed = all.dismissed + assertIs<Trouble.SetupFailed>(trouble(all)).key)
        assertEquals(Trouble.SignedOut::class, kind(all))
    }

    @Test
    fun `lost work and a failed setup also show while the agent works`() {
        val lost = LostWork(ServerValue.Known(LostWork.Restored.Earlier), null)
        val working = facts(LiveState.Working) { prompt("u7", "running").signIn("mcp-tool-call") }
        assertEquals(Trouble.ToolSignIn::class, kind(working))
        assertEquals(Trouble.WorkLost::class, kind(working.copy(lostWork = lost)))
        val setup = workspace { copy(setup = WorkspaceSetup("failed", 1, null)) }
        assertEquals(Trouble.SetupFailed::class, kind(working.copy(workspace = setup)))
    }

    @Test
    fun `a workspace that is put away says nothing`() {
        val archived = workspace(WorkspaceState.Failed) { copy(archivedAt = "2026-12-24T18:20:00.000Z") }
        assertNull(trouble(facts.copy(workspace = archived)))
        assertNull(trouble(facts.copy(workspace = workspace(WorkspaceState.Deleting))))
        assertNull(trouble(facts.copy(workspace = workspace(WorkspaceState.Deleted))))
        assertEquals(Trouble.CloudIsOff, trouble(facts.copy(workspace = archived, isCloudOff = true)))
    }

    @Test
    fun `nothing about the turn shows while something runs, waits or stops`() {
        for (live in listOf(LiveState.Queued, LiveState.Working, LiveState.Waiting, LiveState.Stopping)) {
            assertNull(trouble(facts.copy(live = live)), "$live")
        }
        for (live in listOf(LiveState.Idle, LiveState.Failed, null)) {
            assertEquals(Trouble.SignedOut::class, kind(facts.copy(live = live)), "$live")
        }
    }

    @Test
    fun `a failed try of a turn that still runs says nothing`() {
        val again = facts(LiveState.Working) { prompt("u7", "running").failure() }
        assertNull(trouble(again))
        assertNull(trouble(again.copy(live = null)), "it may go on")
        assertEquals(Trouble.StoppedWorking::class, kind(again.copy(live = LiveState.Failed)), "the record comes late")
        assertNull(
            trouble(facts(LiveState.Failed) { prompt("u7", "running").answer() }),
            "the cause comes with the list",
        )
    }

    @Test
    fun `a newer message ends the trouble of the one before`() {
        for (state in TurnEnd.State.entries - TurnEnd.State.Failed - TurnEnd.State.Interrupted) {
            val sent = facts.copy(ends = listOf(end("u7", TurnEnd.State.Failed), end("u8", state)))
            assertNull(trouble(sent), "$state")
        }
        val unknown = TurnEnd("u8", ServerValue.Unknown("deferred"))
        assertNull(trouble(facts.copy(ends = listOf(unknown))))
        assertNull(trouble(facts { prompt("u7", "failed").failure().prompt("u8").answer() }))
        assertNull(trouble(facts { prompt("u7", "failed").failure().prompt("u8", status = null) }))
    }

    @Test
    fun `a newer message can have a trouble of its own`() {
        val u8 = end("u8", TurnEnd.State.Failed)
        assertEquals(Trouble.NotDelivered("u8", listOf(Action.TryAgain)), trouble(facts.copy(ends = listOf(u8))))
        val interrupted = end("u8", TurnEnd.State.Interrupted)
        assertEquals("u8", assertIs<Trouble.StoppedWorking>(trouble(facts.copy(ends = listOf(interrupted)))).turnId)
    }

    @Test
    fun `a list from before the newest message says nothing about it`() {
        val old = arrayOf(end("u5", TurnEnd.State.Completed), end("u6", TurnEnd.State.Interrupted))
        assertNull(trouble(facts(ends = old) { prompt("u6", "failed").prompt("u7").answer() }))
        val failed = facts(ends = old) { prompt("u6").answer().prompt("u7", stopReason = "max_tokens").answer() }
        assertEquals(Trouble.CutOff("u7", listOf(Action.Continue)), trouble(failed))
    }

    @Test
    fun `a message sent into the turn is no newer one`() {
        val ends = arrayOf(end("u7", TurnEnd.State.Failed).copy(begun = true), end("u8", TurnEnd.State.Completed))
        val steered =
            facts(ends = ends) {
                prompt("u7", "failed").answer().prompt("u8", status = null, steers = "u7")
                failure(cloud = provider("rate-limited"))
            }
        assertEquals(Trouble.UsageLimit("u7", null, listOf(Action.TryAgain)), trouble(steered))
    }

    @Test
    fun `the list wins over a record that was never finished`() {
        fun cut(end: TurnEnd) = trouble(facts(ends = arrayOf(end)) { prompt("u7", "running").answer() })

        assertEquals(
            Trouble.StoppedWorking("u7", null, listOf(Action.TryAgain)),
            cut(end("u7", TurnEnd.State.Interrupted)),
        )
        assertNull(cut(end("u7", TurnEnd.State.Completed)))
        assertNull(cut(end("u7", TurnEnd.State.Accepted)))
        val begun = cut(end("u7", TurnEnd.State.Failed).copy(begun = true))
        assertEquals(Trouble.StoppedWorking("u7", null, listOf(Action.TryAgain)), begun)
    }

    @Test
    fun `a record that ended wins over a list that is behind`() {
        val behind = facts.copy(ends = listOf(end("u7", TurnEnd.State.Accepted)))
        assertEquals(Trouble.SignedOut::class, kind(behind))
        assertEquals(
            Trouble.SignedOut::class,
            kind(facts.copy(ends = listOf(TurnEnd("u7", ServerValue.Unknown("done"))))),
        )
        assertEquals(
            Trouble.SignedOut::class,
            kind(behind.copy(live = null, workspace = workspace(WorkspaceState.Stopped))),
        )
    }

    @Test
    fun `a cancelled message is not a failed one, whatever its notice says`() {
        assertNull(trouble(facts.copy(ends = listOf(end("u7", TurnEnd.State.Cancelled)))))
        val slept =
            end("u7", TurnEnd.State.Cancelled).copy(cancelCause = ServerValue.Known(TurnEnd.CancelCause.Sleep))
        assertEquals(Trouble.FellAsleep::class, kind(facts.copy(ends = listOf(slept))))
        assertEquals(Trouble.DidNotStart::class, kind(facts.copy(ends = listOf(slept.copy(startFailed = true)))))
        val stopped = facts { prompt("u7", "cancelled", "cancelled").failure() }
        assertNull(trouble(stopped))
        assertNull(trouble(stopped.copy(ends = listOf(end("u7", TurnEnd.State.Failed)))))
    }

    @Test
    fun `how the answer ended comes before a failure`() {
        val both = facts { prompt("u7", "failed", "blocking_limit").failure(cloud = provider("auth-required")) }
        assertEquals(Trouble.UsageLimit::class, kind(both))
        val cut =
            facts { prompt("u7", stopReason = "max_tokens").answer().failure(code = "claude-background-failed") }
        assertEquals(Trouble.CutOff::class, kind(cut))
        val ended = facts { prompt("u7", stopReason = "max_tokens") }
        assertEquals(Trouble.CutOff::class, kind(ended.copy(ends = listOf(end("u7", TurnEnd.State.Completed)))))
        assertEquals(Trouble.CutOff::class, kind(ended.copy(ends = listOf(end("u7", TurnEnd.State.Interrupted)))))
    }

    @Test
    fun `a failure of a turn that ended well, or that went on, isn't shown`() {
        assertNull(trouble(facts { prompt("u7").failure().answer() }))
        assertNull(trouble(facts { prompt("u7").failure() }), "only one of its background work counts then")
        assertNull(trouble(facts { prompt("u7").failure(code = "claude-background-failed").answer("Going on.") }))
        val twice = facts { prompt("u7", "failed").failure(message = "First.").answer().failure(message = "Second.") }
        assertEquals("Second.", assertIs<Trouble.StoppedWorking>(trouble(twice)).words)
        val passed = facts { prompt("u7", "failed").failure(cloud = provider("rate-limited")).answer() }
        assertEquals(Trouble.StoppedWorking("u7", null, listOf(Action.TryAgain)), trouble(passed), "that was not why")
    }

    @Test
    fun `a tool comes after how the turn ended`() {
        assertEquals(
            Trouble.CutOff::class,
            kind(facts { prompt("u7", stopReason = "max_tokens").signIn("mcp-tool-call").answer() }),
        )
        assertEquals(Trouble.ToolSignIn::class, kind(facts { prompt("u7").signIn("mcp-tool-call").answer() }))
        val sent = facts(ends = arrayOf(end("u8", TurnEnd.State.Queued))) { prompt("u7").signIn("mcp-tool-call") }
        assertNull(trouble(sent), "the next message ends it")
    }

    @Test
    fun `a message that waits behind doesn't hide what the running turn waits for`() {
        val waits = end("u8", TurnEnd.State.Queued)
        val asks =
            facts(LiveState.Working, end("u7", TurnEnd.State.Accepted), waits) {
                prompt("u7", "running").signIn("mcp-sign-in-wait")
            }
        assertEquals(Trouble.ToolSignIn::class, kind(asks))
        val next = facts(LiveState.Working, end("u8", TurnEnd.State.Accepted)) { prompt("u7").signIn("mcp-tool-call") }
        assertNull(trouble(next), "that turn is over")
    }

    @Test
    fun `a message that waits behind hides that the turn before fell asleep`() {
        val running = end("u7", TurnEnd.State.Accepted)
        val asleep =
            facts(
                null,
                running,
            ) { prompt("u7", "running").answer() }.copy(workspace = workspace(WorkspaceState.Stopped))
        assertEquals(Trouble.FellAsleep::class, kind(asleep))
        assertNull(trouble(asleep.copy(ends = listOf(running, end("u8", TurnEnd.State.Queued)))))
    }

    @Test
    fun `a chat that is loading or empty has no trouble`() {
        assertNull(trouble(TroubleFacts(ME)))
        assertNull(trouble(facts.copy(transcript = chat().transcript)))
        val interrupted = listOf(end("u7", TurnEnd.State.Interrupted))
        assertNull(trouble(facts.copy(transcript = null, ends = interrupted)), "the transcript may say more")
        assertEquals(Trouble.SignedOut::class, kind(facts.copy(workspace = null, live = null)), "what was saved")
    }

    @Test
    fun `a turn that ended well is quiet`() {
        val well = facts { prompt("u7").tool().answer() }
        assertNull(trouble(well))
        assertNull(trouble(well.copy(ends = listOf(end("u7", TurnEnd.State.Completed)))))
        assertNull(trouble(well.copy(live = null, workspace = null)))
        assertNull(trouble(facts { prompt("u7").retry().answer() }))
    }
}
