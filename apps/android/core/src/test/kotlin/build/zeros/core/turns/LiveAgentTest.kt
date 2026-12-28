package build.zeros.core.turns

import build.zeros.core.link.LinkState
import build.zeros.core.link.text
import build.zeros.core.turns.ChatOnPhone.Companion.task
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

/** What a phone knows of the agent of a chat, on a real link. */
class LiveAgentTest {
    private fun chat(test: suspend TestScope.(ChatOnPhone) -> Unit) = runTest { test(ChatOnPhone(this)) }

    private val nothing = LiveBackground(emptyList())
    private val unknown = AgentNow()
    private val resting = AgentNow(isWorking = false, nothing)
    private val gone = resting.copy(isGone = true)

    @Test
    fun `nothing is known before the workspace answered`() =
        chat { chat ->
            chat.phone.show("chat")
            assertEquals(unknown, chat.now)
            chat.phone.ready()
            assertEquals(unknown, chat.now)

            val asked = chat.phone.received().single()
            assertEquals("AGENT_LOAD_SESSION", asked.text("type"))
            assertEquals("claude", asked.text("agentId"))
            assertEquals("chat", asked.text("chatId"))
            assertEquals("true", asked.text("adoptOnly"), "it must not start the agent")
            chat.loaded(asked, isInTurn = true, tasks = listOf(task("a")), isWaiting = true)
            assertEquals(true, chat.now.isWorking)
            assertEquals(
                LiveBackground(listOf(LiveTask("a", "Task a", "local_bash", "run a", startedAt = 5)), isAwaited = true),
                chat.now.background,
            )
        }

    @Test
    fun `an agent that doesn't run does nothing`() =
        chat { chat ->
            chat.phone.open("chat")
            chat.refuse(chat.phone.received().single(), "session-expired")
            assertEquals(gone, chat.now)
            chat.turn("one", "running")
            assertFalse(chat.now.isGone, "it began again")
        }

    @Test
    fun `a turn begins and ends`() =
        chat { chat ->
            chat.open()
            assertEquals(resting, chat.now)
            chat.turn("one", "running")
            assertEquals(true, chat.now.isWorking)
            chat.turn("one", "completed")
            assertEquals(false, chat.now.isWorking)
            for (end in listOf("failed", "cancelled")) {
                chat.turn(end, "running")
                chat.turn(end, end)
                assertEquals(false, chat.now.isWorking, end)
            }
        }

    @Test
    fun `the end of a turn that another one replaced changes nothing`() =
        chat { chat ->
            chat.open()
            chat.turn("one", "running")
            chat.turn("two", "running")
            chat.turn("one", "cancelled")
            assertEquals(true, chat.now.isWorking)
            chat.turn("two", "completed")
            assertEquals(false, chat.now.isWorking)
        }

    @Test
    fun `an agent that says it rests doesn't work, unless it waits for something`() =
        chat { chat ->
            chat.open(isInTurn = true)
            chat.background(activity = "idle")
            chat.turn("one", "running")
            assertEquals(false, chat.now.isWorking, "the workspace only repeats that this turn runs")
            chat.background(task("a"), activity = "idle")
            assertEquals(true, chat.now.isWorking)
            chat.background(activity = "idle")
            chat.workflow("running")
            assertEquals(true, chat.now.isWorking)
            chat.workflow("completed")
            assertEquals(false, chat.now.isWorking)
            chat.turn("next", "running")
            assertEquals(true, chat.now.isWorking, "it rested before this turn")
        }

    @Test
    fun `an agent works between two turns when it says so`() =
        chat { chat ->
            chat.open()
            chat.background(task("a"), activity = "running")
            assertEquals(true, chat.now.isWorking)
            chat.background(task("a"))
            assertEquals(false, chat.now.isWorking)
        }

    @Test
    fun `tasks come and go`() =
        chat { chat ->
            chat.open()
            chat.background(task("a"), task("b"), isWaiting = true)
            assertEquals(listOf("a", "b"), chat.tasks)
            assertEquals(true, chat.now.background?.isAwaited)
            chat.background(task("b"))
            assertEquals(listOf("b"), chat.tasks)
            assertEquals(false, chat.now.background?.isAwaited)
            chat.background()
            assertEquals(nothing, chat.now.background)
        }

    @Test
    fun `another process of the agent has no tasks of the last one`() =
        chat { chat ->
            chat.open(isInTurn = true, tasks = listOf(task("a")))
            chat.turn("next", "running", execution = "session-2")
            assertEquals(AgentNow(isWorking = true, nothing), chat.now)
            chat.phone.ask("AGENT_LOAD_SESSION", """{"chatId":"chat"}""")
            chat.loaded(chat.phone.received().single(), tasks = listOf(task("b")), execution = "session-3")
            assertEquals(listOf("b"), chat.tasks)
            assertEquals(false, chat.now.isWorking)
        }

    @Test
    fun `other chats and wrong messages change nothing`() =
        chat { chat ->
            chat.open(tasks = listOf(task("a")))
            val before = chat.now
            chat.turn("one", "running", chatId = "other")
            chat.update("""{"sessionUpdate":"turn_state"}""", chatId = "other")
            chat.phone.say("""{"type":"AGENT_SESSION_UPDATE","chatId":"chat"}""")
            chat.phone.say("""{"type":"AGENT_SESSION_UPDATE","chatId":"chat","notification":[1]}""")
            chat.update("[]")
            chat.update("""{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}""")
            chat.update("""{"sessionUpdate":{"turn_state":1}}""")
            assertEquals(before, chat.now)
        }

    @Test
    fun `a task without an id or a start is none, and there are never too many`() =
        chat { chat ->
            chat.open()
            chat.background("7", "{}", """{"taskId":"a"}""", """{"taskId":"b","startedAt":1}""")
            assertEquals(listOf(LiveTask("b", "", null, null, 1)), chat.now.background?.tasks)
            chat.background(*Array(500) { task("$it") })
            assertEquals(100, chat.tasks?.size)
        }

    @Test
    fun `nothing is known while the link is broken, and all is asked again`() =
        chat { chat ->
            chat.open(isInTurn = true, tasks = listOf(task("a")))
            chat.phone.breaks(IOException())
            assertEquals(unknown, chat.now)
            chat.wait(5.seconds)
            chat.phone.ready()
            assertEquals(LinkState.Open, chat.phone.state)
            assertEquals(unknown, chat.now, "what it knew may be over")
            chat.loaded(chat.phone.received().single())
            assertEquals(resting, chat.now)
        }

    @Test
    fun theSleepingWorkspaceKeepsTheKnownTaskUntilItCanBeAskedAgain() =
        chat { chat ->
            chat.open(isInTurn = true, tasks = listOf(task("a")))
            val known = chat.now.background
            chat.phone.machine.refusal = 409 to "cloud_workspace_not_running"
            chat.phone.breaks(IOException())
            chat.wait(5.seconds)
            assertEquals(LinkState.Asleep, chat.phone.state)
            assertEquals(gone.copy(background = known), chat.now)
        }

    @Test
    fun `nothing works while the workspace sleeps`() =
        chat { chat ->
            chat.phone.machine.refusal = 409 to "cloud_workspace_not_running"
            chat.phone.show("chat")
            assertEquals(LinkState.Asleep, chat.phone.state)
            assertEquals(gone.copy(background = null), chat.now, "sleep gives no evidence against the saved tasks")
        }

    @Test
    fun `an answer from before is not taken for true`() =
        chat { chat ->
            chat.phone.show()
            val screen = chat.phone.open("chat")
            chat.loaded(chat.phone.received().single(), isInTurn = true, tasks = listOf(task("old")))
            assertEquals(true, chat.now.isWorking)
            // The person looks at another chat for a while, and nobody hears of the end.
            screen.cancel()
            chat.leave()
            chat.wait(10.seconds)
            chat.turn("one", "completed")
            chat.phone.show("chat")
            chat.look()
            assertEquals(unknown, chat.now)
            chat.loaded(chat.phone.received().single())
            assertEquals(resting, chat.now)
        }

    @Test
    fun `what comes right after the answer counts more than the answer`() =
        chat { chat ->
            chat.phone.open("chat")
            val asked = chat.phone.received().single()
            chat.phone.machine.answer(asked, "AGENT_SESSION_LOADED", chat.answer(isInTurn = false))
            chat.turn("one", "running")
            assertEquals(true, chat.now.isWorking)
        }

    @Test
    fun `an agent that begins just when it was asked for is asked for again`() =
        chat { chat ->
            chat.phone.open("chat")
            val asked = chat.phone.received().single()
            chat.turn("one", "running")
            assertEquals(unknown, chat.now)
            chat.refuse(asked, "session-expired")
            assertEquals(unknown, chat.now)
            chat.wait(2.seconds)
            chat.loaded(chat.phone.received().single(), isInTurn = true)
            assertEquals(true, chat.now.isWorking)
        }

    @Test
    fun `an agent that ends after it said something does nothing`() =
        chat { chat ->
            chat.open(isInTurn = true)
            chat.turn("one", "running")
            chat.phone.ask("AGENT_LOAD_SESSION", """{"chatId":"chat"}""")
            chat.refuse(chat.phone.received().single(), "session-expired")
            chat.wait(2.seconds)
            chat.refuse(chat.phone.received().single(), "session-expired")
            assertEquals(gone, chat.now)
            chat.wait(60.seconds)
            assertTrue(chat.phone.received().isEmpty())
        }

    @Test
    fun `a workspace that has just started is asked again, ever more seldom`() =
        chat { chat ->
            chat.phone.open("chat")
            chat.refuse(chat.phone.received().single(), "WORKSPACE_STARTING")
            assertEquals(unknown, chat.now)
            chat.wait(2.seconds)
            chat.refuse(chat.phone.received().single(), "WORKSPACE_STARTING")
            chat.wait(3.seconds)
            assertTrue(chat.phone.received().isEmpty())
            chat.wait(1.seconds)
            chat.loaded(chat.phone.received().single())
            assertEquals(resting, chat.now)
        }

    @Test
    fun `an agent that can't be asked for is known as soon as it says something`() =
        chat { chat ->
            chat.phone.open("chat")
            chat.refuse(chat.phone.received().single(), "NOT_FOUND")
            assertEquals(unknown, chat.now)
            chat.turn("one", "running")
            assertEquals(true, chat.now.isWorking)
            assertNull(chat.now.background)
            chat.wait(60.seconds)
            assertTrue(chat.phone.received().isEmpty())
        }
}
