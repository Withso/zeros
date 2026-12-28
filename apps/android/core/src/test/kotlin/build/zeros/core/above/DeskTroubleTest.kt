package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import build.zeros.core.send.CancelCause
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptState
import build.zeros.core.send.SendOptions
import build.zeros.core.trouble.LostWork
import build.zeros.core.trouble.Stopped
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.core.trouble.TroubledChat
import build.zeros.core.trouble.TroubledChat.Companion.LINEAR
import kotlinx.coroutines.CompletableDeferred
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private val FAILED: TroubledChat.() -> Unit = {
    prompt("u1", status = "failed")
    failure("u1", message = "The disk is full.")
}

/** What the card above the field says, and that nothing is said too early. */
class DeskTroubleTest {
    private fun DeskPhone.begins(build: TroubledChat.() -> Unit) {
        start()
        live(LiveState.Idle)
        shows(build = build)
    }

    @Test
    fun `nothing is said before all that decides it is known`() =
        desk { phone ->
            phone.start()
            phone.shows(build = FAILED)
            val history = CompletableDeferred<Unit>()
            phone.chat.hold = history
            val screen = phone.opens()
            phone.live(LiveState.Idle)
            assertEquals(listOf(null), screen.troubles)
            history.complete(Unit)
            phone.pass()
            assertEquals("The disk is full.", assertIs<Trouble.StoppedWorking>(screen.trouble).words)
            assertEquals(2, screen.troubles.size)
        }

    @Test
    fun `without a word from the live connection the card waits a few seconds, and not without a network`() =
        desk { phone ->
            phone.start()
            phone.shows(build = FAILED)
            val screen = phone.opens()
            phone.pass(4.seconds)
            assertNull(screen.trouble)
            phone.pass(2.seconds)
            assertNotNull(screen.trouble)

            phone.pass(1.minutes)
            phone.hasNetwork.value = false
            phone.start()
            val offline = phone.opens()
            assertNotNull(offline.trouble)
        }

    @Test
    fun `what the phone saved of a workspace says nothing about now`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true)
            phone.begins { prompt("u1") }
            phone.pass()

            phone.workspace = phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Running))
            phone.start()
            phone.live(LiveState.Idle)
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf(null), screen.troubles)
        }

    @Test
    fun `a list that can't be read keeps nothing back, and what was saved of it still doesn't count`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true)
            phone.begins { prompt("u1") }
            phone.pass()

            phone.isListUnreachable = true
            phone.start()
            phone.live(LiveState.Idle)
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf(null), screen.troubles)
            phone.shows(build = FAILED)
            assertIs<Trouble.StoppedWorking>(screen.trouble)
            phone.isListUnreachable = false
            phone.home.refresh()
            phone.pass()
            assertIs<Trouble.DidNotStart>(screen.trouble)
        }

    @Test
    fun `a workspace that failed is said at once, and goes when it runs`() =
        desk { phone ->
            phone.workspace =
                phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true)
            phone.start()
            phone.shows { prompt("u1") }
            val screen = phone.opens()
            assertEquals(Trouble.DidNotStart(true, null, listOf(Action.Recover)), screen.trouble)
            phone.changes(WorkspaceState.Running)
            assertNull(screen.trouble)
        }

    @Test
    fun `a session that was read a moment ago isn't read again, and a saved one is`() =
        desk { phone ->
            phone.begins(FAILED)
            val screen = phone.opens()
            screen.leaves()
            val before = phone.chat.reads
            phone.pass(5.seconds)
            val again = phone.opens()
            assertNotNull(again.trouble)
            // Only the screen's own.
            assertEquals(before + 1, phone.chat.reads)
        }

    @Test
    fun `coming back soon shows the same, and later nothing old`() =
        desk { phone ->
            phone.begins(FAILED)
            phone.opens().leaves()
            phone.pass(30.seconds)
            phone.chat.hold = CompletableDeferred()
            assertNotNull(phone.opens().also { it.leaves() }.trouble)

            phone.pass(2.minutes)
            assertNull(
                phone
                    .desk()
                    .state.value.trouble,
            )
            phone.chat.hold = null
            phone.chat.shows { prompt("u2") }
            val later = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf(null), later.troubles)
        }

    @Test
    fun `while nobody looks nothing changes`() =
        desk { phone ->
            phone.begins(FAILED)
            val screen = phone.opens()
            screen.leaves()
            phone.pass()
            val trouble = assertNotNull(screen.trouble)
            phone.live(LiveState.Working)
            assertEquals(trouble, screen.trouble)
            phone.changes(WorkspaceState.Failed)
            assertEquals(trouble, screen.trouble)
        }

    @Test
    fun `the end of a turn that the session doesn't tell is asked for once it had its moment`() =
        desk { phone ->
            phone.begins { prompt("u1", status = "running") }
            phone.chat.prompts.others("u1")
            val turn = phone.chat.prompts["u1"]
            turn.state = PromptState.Accepted
            phone.live(LiveState.Working)
            phone.shows { prompt(turn.id, status = "running") }
            val screen = phone.opens()
            phone.pass(1.minutes)
            assertEquals(listOf("wake"), phone.chat.prompts.asked)

            turn.state = PromptState.Cancelled
            turn.cause = CancelCause.WorkspaceSilent
            phone.live(LiveState.Idle)
            phone.pass(1.seconds)
            assertEquals(listOf("wake"), phone.chat.prompts.asked)
            phone.pass(2.seconds)
            assertEquals(Trouble.StoppedAnswering(turn.id, listOf(Action.Continue)), screen.trouble)
            assertEquals(listOf("wake", "read 0"), phone.chat.prompts.asked)
            phone.pass(10.minutes)
            assertEquals(listOf("wake", "read 0"), phone.chat.prompts.asked)
        }

    @Test
    fun `a turn that the session ends by itself asks nobody`() =
        desk { phone ->
            phone.begins { prompt("u1", status = "running") }
            phone.live(LiveState.Working)
            phone.opens()
            phone.live(LiveState.Idle)
            phone.pass(1.seconds)
            phone.shows { prompt("u1") }
            phone.pass(5.minutes)
            assertEquals(listOf("wake"), phone.chat.prompts.asked)
        }

    @Test
    fun `it isn't asked on and on when the server doesn't know either`() =
        desk { phone ->
            phone.begins { prompt("other-u1", status = "running") }
            phone.chat.prompts
                .others("u1")
                .state = PromptState.Accepted
            phone.opens()
            phone.pass(60.minutes)
            assertEquals(listOf("wake") + List(3) { "read 0" }, phone.chat.prompts.asked)
            // A sign that something changed.
            phone.hasNetwork.value = false
            phone.pass()
            phone.hasNetwork.value = true
            phone.pass(3.seconds)
            assertEquals(listOf("wake") + List(4) { "read 0" }, phone.chat.prompts.asked)
        }

    @Test
    fun `what the server and the session say about one end shows at once`() =
        desk { phone ->
            phone.begins { prompt("other-u1", status = "running") }
            phone.chat.prompts.others("u1").apply {
                state = PromptState.Failed
                begun = true
            }
            phone.chat.shows {
                prompt("other-u1", status = "failed")
                failure("other-u1", TroubledChat.provider("rate-limited"))
            }
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf(null, "UsageLimit"), screen.troubles.map { it?.javaClass?.simpleName })
        }

    @Test
    fun `an end that the server tells waits for what the session says about it`() =
        desk { phone ->
            phone.begins { prompt("other-u1", status = "running") }
            val screen = phone.opens()
            phone.chat.prompts.others("u1").apply {
                state = PromptState.Failed
                begun = true
            }
            // Nobody told the phone that the session went on.
            phone.chat.shows {
                prompt("other-u1", status = "failed")
                failure("other-u1", TroubledChat.provider("rate-limited"))
            }
            val reading = CompletableDeferred<Unit>()
            phone.chat.hold = reading
            phone.pass(6.seconds)
            assertEquals(1, screen.state.send.ends.size)
            assertEquals(listOf(null), screen.troubles)
            reading.complete(Unit)
            phone.pass()
            assertEquals(listOf(null, "UsageLimit"), screen.troubles.map { it?.javaClass?.simpleName })
        }

    @Test
    fun `who stopped a turn is told from this phone's Stop and the server's list`() =
        desk { phone ->
            phone.begins {
                prompt("other-u1", status = "cancelled")
                prompt("u2")
                prompt("other-u3", status = "cancelled")
            }
            phone.chat.prompts
                .others("u3")
                .state = PromptState.Cancelled
            val screen = phone.opens()
            assertEquals(Stopped.Unknown, screen.states.last { it.stopped.any() }.stopped["other-u1"])
            phone.pass(10.seconds)
            assertEquals(mapOf("other-u1" to Stopped.Unknown, "other-u3" to Stopped.Elsewhere), screen.state.stopped)
            assertNull(screen.trouble)

            phone.shows { prompt("other-u4", status = "running") }
            phone.chat.prompts
                .others("u4")
                .state = PromptState.Accepted
            phone.live(LiveState.Working)
            screen.desk.stop()
            phone.pass()
            phone.live(LiveState.Idle)
            phone.shows { prompt("other-u4", status = "cancelled") }
            assertEquals(mapOf("other-u4" to Stopped.Here), screen.state.stopped)
        }

    @Test
    fun `a new message of this phone ends the card at once`() =
        desk { phone ->
            phone.begins(FAILED)
            val screen = phone.opens()
            assertNotNull(screen.trouble)
            screen.desk.sender.send(MessageContent("Next"), SendOptions(AgentId.Claude))
            phone.pass()
            assertNull(screen.trouble)
        }

    @Test
    fun `a message that never ran and isn't here is nobody's trouble on this phone`() =
        desk { phone ->
            phone.begins { prompt("other-u1", status = "running") }
            phone.chat.prompts
                .others("u1")
                .state = PromptState.Completed
            phone.chat.prompts
                .others("u2")
                .state = PromptState.Failed
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(2, screen.state.send.ends.size)
            assertEquals(listOf(null), screen.troubles)
        }

    @Test
    fun `a workspace that fell asleep again under someone's message needs a start`() =
        desk { phone ->
            phone.workspace = phone.workspace?.copy(state = ServerValue.Known(WorkspaceState.Stopped))
            phone.begins { prompt("u1") }
            // The list says that the workspace changed at 14:00.
            phone.chat.prompts
                .others("u2")
                .acceptedAt = "2026-12-26T13:50:00.000Z"
            val screen = phone.opens()
            phone.pass(10.seconds)
            assertEquals(emptyList(), screen.state.send.ends)
            screen.desk.sender.readEnds()
            phone.pass()
            assertEquals(Trouble.DidNotStart(true, null, listOf(Action.Start)), screen.trouble)
        }

    @Test
    fun `whoever signs in on the Mac can try again here`() =
        desk { phone ->
            phone.logins = setOf("codex")
            phone.begins {
                prompt("u1", status = "failed")
                failure("u1", cloud = """{"source":"provider","provider":"claude","reason":"auth-required"}""")
            }
            val screen = phone.opens()
            phone.pass(1.minutes)
            assertEquals(emptyList(), assertIs<Trouble.SignedOut>(screen.trouble).actions)
            phone.logins = setOf("codex", "claude")
            phone.pass(30.seconds)
            assertEquals(listOf(Action.TryAgain), screen.trouble?.actions)
            // Then nobody asks any more.
            val asked = phone.loginsAsked
            phone.pass(5.minutes)
            assertEquals(asked, phone.loginsAsked)
            screen.desk.act(assertNotNull(screen.trouble), Action.TryAgain)
            phone.pass()
            assertEquals(listOf("Fix the tests"), phone.chat.prompts.texts)
        }

    @Test
    fun `nobody asks for a login while the agent has one, or without a screen`() =
        desk { phone ->
            phone.begins(FAILED)
            val screen = phone.opens()
            phone.pass(5.minutes)
            assertEquals(0, phone.loginsAsked)
            phone.shows {
                prompt("u1", status = "failed")
                failure("u1", cloud = """{"source":"provider","provider":"claude","reason":"auth-required"}""")
            }
            phone.pass()
            assertEquals(1, phone.loginsAsked)
            screen.leaves()
            phone.pass(5.minutes)
            assertEquals(1, phone.loginsAsked)
        }

    @Test
    fun `the agent reconnects`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Working)
            phone.shows {
                prompt("u1", status = "running")
                retry()
            }
            val screen = phone.opens()
            assertNotNull(screen.state.reconnecting)
            phone.shows {
                prompt("u1", status = "running")
                retry()
                answer("Here I am")
            }
            assertNull(screen.state.reconnecting)
        }

    @Test
    fun `lost work is put away for all sessions, also after a restart`() =
        desk { phone ->
            val lost = LostWork(ServerValue.Known(LostWork.Restored.Nothing), "2026-12-24T18:20:00.000Z")
            phone.workspace = phone.workspace?.copy(lostWork = lost)
            phone.begins { prompt("u1") }
            val screen = phone.opens()
            val other = phone.opens(OTHER)
            val trouble = assertIs<Trouble.WorkLost>(screen.trouble)
            assertEquals(trouble, other.trouble)
            screen.desk.act(trouble, Action.Dismiss)
            phone.pass()
            assertEquals(listOf(null, null), listOf(screen.trouble, other.trouble))

            phone.start()
            phone.live(LiveState.Idle)
            val again = phone.opens()
            phone.pass(10.seconds)
            assertEquals(listOf(null), again.troubles)
            phone.changes { copy(lostWork = lost.copy(stoppedAt = "2026-12-25T18:20:00.000Z")) }
            assertIs<Trouble.WorkLost>(again.trouble)
        }

    @Test
    fun `a tool without a sign-in is put away for its chat`() =
        desk { phone ->
            phone.begins {
                prompt("u1")
                signIn("mcp-tool-call")
            }
            val screen = phone.opens()
            val trouble = assertIs<Trouble.ToolSignIn>(screen.trouble)
            assertEquals(LINEAR, trouble.serverId)
            screen.desk.act(trouble, Action.Dismiss)
            phone.pass()
            assertNull(screen.trouble)
            phone.shows {
                prompt("u1")
                prompt("u2")
                signIn("mcp-tool-call")
            }
            assertNull(screen.trouble)
            phone.start()
            phone.live(LiveState.Idle)
            assertNull(phone.opens().trouble)
        }

    @Test
    fun `an organization without cloud workspaces says only that`() =
        desk { phone ->
            phone.begins(FAILED)
            phone.isCloudOff.value = true
            phone.pass()
            val screen = phone.opens()
            assertEquals(Trouble.CloudIsOff, screen.states.first().trouble)
            assertTrue(screen.state.isCloudOff)
            phone.isCloudOff.value = false
            phone.pass()
            assertIs<Trouble.StoppedWorking>(screen.trouble)
        }

    @Test
    fun `a message from before the session was cut says nothing`() =
        desk { phone ->
            phone.start()
            phone.live(LiveState.Idle)
            phone.chat.prompts
                .others("u1")
                .state = PromptState.Interrupted
            phone.chat.shows(beforeEpoch = 1) { prompt("other-u1", status = "running") }
            val screen = phone.opens()
            phone.pass(1.minutes)
            assertEquals(listOf(null), screen.troubles)
        }
}
