package build.zeros.core.link

import build.zeros.core.composer.SlashCommand
import build.zeros.core.composer.commands
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

/** What the workspace says to everyone, and to a screen that comes later. */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkFramesTest {
    private fun phone(test: suspend TestScope.(LinkPhone) -> Unit) = runTest { test(LinkPhone(this)) }

    private fun question(
        id: String,
        chat: String = "a",
    ) = """{"type":"AGENT_QUESTION_REQUEST","chatId":"$chat","questionId":"$id","request":{}}"""

    private fun approval(id: String) =
        """{"type":"AGENT_PERMISSION_REQUEST","chatId":"a","permissionId":"$id","request":{}}"""

    private fun commands(
        name: String,
        chat: String = "a",
    ) = """{"type":"AGENT_SESSION_UPDATE","chatId":"$chat","notification":{"sessionId":"s","update":
        {"sessionUpdate":"available_commands_update","availableCommands":[{"name":"$name"}]}}}"""

    private fun TestScope.loaded(
        phone: LinkPhone,
        request: JsonObject,
    ) {
        phone.machine.answer(request, "AGENT_SESSION_LOADED", """"sessionId":"s","executionId":"s"""")
        runCurrent()
    }

    /** Each frame by its type, with the ID of the question or the session. */
    private val List<LinkFrame>.names
        get() =
            map { frame ->
                val id = listOf("questionId", "permissionId", "chatId").firstNotNullOfOrNull { frame.fields.text(it) }
                listOfNotNull(frame.type.removePrefix("AGENT_"), id).joinToString(" ")
            }

    @Test
    fun `a later screen gets the current turn before its questions and never a finished turn`() =
        phone { phone ->
            phone.open("a")
            loaded(phone, phone.received().single())
            phone.say(question("1"))

            fun turn(state: String) =
                phone.say(
                    """{"type":"AGENT_SESSION_UPDATE","chatId":"a","notification":{"update":{
                    "sessionUpdate":"turn_state","turnId":"u1","state":"$state","actingUserId":"someone"}}}""",
                )
            turn("running")
            assertEquals(listOf("SESSION_UPDATE a", "QUESTION_REQUEST 1"), phone.listen().names.takeLast(2))
            turn("completed")
            assertEquals(listOf("ENGINE_READY", "SESSION_LOADED a"), phone.listen().names)
        }

    @Test
    fun `asks for the open questions of the sessions on screen, each time it opens`() =
        phone { phone ->
            phone.show("a")
            phone.show("a")
            val leaving = phone.show("b")
            assertEquals(emptyList(), phone.machine.socket.received())
            phone.ready()
            val loads = phone.received()
            assertEquals(listOf("a", "b"), loads.map { it.text("chatId") })
            assertTrue(loads.all { it.text("type") == "AGENT_LOAD_SESSION" && it.text("adoptOnly") == "true" })
            assertTrue(loads.all { it.text("agentId") == "claude" })

            phone.show("c")
            phone.show("a")
            assertEquals(listOf("c"), phone.received().map { it.text("chatId") })

            leaving.cancel()
            phone.breaks(IOException())
            advanceTimeBy(2.seconds)
            phone.ready()
            assertEquals(listOf("a", "c"), phone.received().map { it.text("chatId") })
        }

    @Test
    fun `a screen that comes later is told what is still open, and then hears the rest`() =
        phone { phone ->
            phone.open("a")
            loaded(phone, phone.received().single())
            phone.say(question("1"))
            phone.say(approval("2"))
            phone.say(question("3"))
            phone.say("""{"type":"AGENT_SESSION_UPDATE","chatId":"a"}""")
            phone.say("""{"type":"AGENT_QUESTION_SETTLED","chatId":"a","questionId":"1"}""")

            val heard = phone.listen()
            val told =
                listOf("ENGINE_READY", "SESSION_LOADED a", "PERMISSION_REQUEST 2", "QUESTION_REQUEST 3")
            assertEquals(told, heard.names)
            phone.say("""{"type":"AGENT_PERMISSION_SETTLED","chatId":"a","permissionId":"2"}""")
            assertEquals(told + "PERMISSION_SETTLED 2", heard.names)
            assertEquals(listOf("ENGINE_READY", "SESSION_LOADED a", "QUESTION_REQUEST 3"), phone.listen().names)
        }

    @Test
    fun `a screen that comes later is told what the agent of each session knows by now`() =
        phone { phone ->
            phone.open()
            phone.say(question("1"))
            phone.say(commands("lint"))
            phone.say(commands("deploy", chat = "b"))
            phone.say(commands("review"))
            phone.say(
                """{"type":"AGENT_SESSION_UPDATE","chatId":"a","notification":{"update":{"sessionUpdate":"x"}}}""",
            )

            val heard = phone.listen()
            assertEquals(
                listOf("ENGINE_READY", "SESSION_UPDATE a", "SESSION_UPDATE b", "QUESTION_REQUEST 1"),
                heard.names,
            )
            val known = heard.asFlow()
            assertEquals(listOf(listOf(SlashCommand("review", ""))), known.commands("a").toList())
            assertEquals(listOf(listOf(SlashCommand("deploy", ""))), known.commands("b").toList())

            // Another process has other agents.
            phone.ready("two")
            assertEquals(listOf("ENGINE_READY"), phone.listen().names)
        }

    @Test
    fun `a session that is loaded again forgets only how that went before`() =
        phone { phone ->
            val leaving = phone.open("a")
            loaded(phone, phone.received().single())
            phone.show("b")
            loaded(phone, phone.received().single())
            phone.say(commands("lint"))
            phone.say(question("1"))
            val all =
                listOf("ENGINE_READY", "SESSION_LOADED a", "SESSION_LOADED b", "SESSION_UPDATE a", "QUESTION_REQUEST 1")
            phone.show("b")
            assertEquals(all, phone.listen().names, "a second screen loads nothing")

            leaving.cancel()
            runCurrent()
            assertEquals(all, phone.listen().names)
            phone.show("a")
            assertEquals(all - "SESSION_LOADED a", phone.listen().names)
            loaded(phone, phone.received().single())
            assertEquals(all.toSet(), phone.listen().names.toSet())
        }

    @Test
    fun `a screen that listens before the link opens misses nothing`() =
        phone { phone ->
            val heard = phone.listen()
            phone.show("a")
            phone.machine.ready()
            phone.machine.socket.send(question("1"), question("2"))
            runCurrent()
            assertEquals(listOf("ENGINE_READY", "QUESTION_REQUEST 1", "QUESTION_REQUEST 2"), heard.names)
        }

    @Test
    fun `a new connection starts anew, so what was settled meanwhile is gone`() =
        phone { phone ->
            phone.open("a")
            phone.say(question("1"))
            phone.say(question("2"))
            val heard = phone.listen()
            phone.breaks(IOException())
            assertEquals(emptyList(), phone.listen().names)
            advanceTimeBy(2.seconds)
            phone.ready()
            phone.say(question("2"))
            assertEquals(listOf("ENGINE_READY", "QUESTION_REQUEST 2"), heard.names.takeLast(2))
            assertEquals(listOf("ENGINE_READY", "QUESTION_REQUEST 2"), phone.listen().names)
        }

    @Test
    fun `a workspace that is ready again on the same connection starts anew as well`() =
        phone { phone ->
            phone.open("a")
            phone.say(question("1"))
            phone.received()
            phone.ready("two")
            assertEquals(listOf("a"), phone.received().map { it.text("chatId") })
            assertEquals(listOf("ENGINE_READY"), phone.listen().names)
            assertEquals(1, phone.sockets)
        }

    @Test
    fun `a session that someone asks to load is told to everyone, with its ID`() =
        phone { phone ->
            phone.open()
            val heard = phone.listen()
            val answer = phone.ask("AGENT_LOAD_SESSION", """{"agentId":"claude","chatId":"a","adoptOnly":true}""")
            loaded(phone, phone.received().single())
            assertTrue(""""sessionId":"s"""" in answer.now.getOrThrow())
            assertEquals("SESSION_LOADED a", heard.names.last())
        }

    @Test
    fun `a session whose agent doesn't run is told to everyone, also later`() =
        phone { phone ->
            phone.open("a")
            val heard = phone.listen()
            phone.machine.answer(phone.received().single(), "AGENT_ERROR", """"code":"session-expired"""")
            runCurrent()
            assertEquals(listOf("ENGINE_READY", "SESSION_NOT_LOADED a"), heard.names)
            assertEquals(
                "session-expired",
                phone
                    .listen()
                    .last()
                    .fields
                    .text("code"),
            )
        }
}
