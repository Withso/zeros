package build.zeros.core.link

import kotlinx.coroutines.ExperimentalCoroutinesApi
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
    fun `a session whose agent doesn't run is no news`() =
        phone { phone ->
            phone.open("a")
            val heard = phone.listen()
            phone.machine.answer(phone.received().single(), "AGENT_ERROR", """"code":"session-expired"""")
            runCurrent()
            assertEquals(listOf("ENGINE_READY"), heard.names)
        }
}
