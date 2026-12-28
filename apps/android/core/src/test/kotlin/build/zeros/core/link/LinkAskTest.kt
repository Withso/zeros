package build.zeros.core.link

import build.zeros.core.CloudFailure
import build.zeros.core.CloudFailure.Reason
import build.zeros.core.link.LinkPhone.Companion.failure
import build.zeros.core.link.LinkPhone.Companion.json
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What is asked over a link, and which answer belongs to it. */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkAskTest {
    private fun phone(test: suspend TestScope.(LinkPhone) -> Unit) = runTest { test(LinkPhone(this)) }

    private fun TestScope.wait(time: Duration) {
        advanceTimeBy(time)
        runCurrent()
    }

    @Test
    fun `a reply authorized before reconnect cannot go to a new socket of the same worker`() =
        phone { phone ->
            phone.open()
            val ready = phone.listen().single()
            phone.breaks(IOException())
            wait(2.seconds)
            phone.ready()
            assertEquals(ready, phone.listen().single())
            assertFailsWith<CloudFailure> {
                phone.link.reply("AGENT_QUESTION_RESPONSE", json("{}"), ready) {}
            }
            assertTrue(phone.received().isEmpty())
        }

    @Test
    fun `preview needs the explicit wake protocol on this connection`() =
        phone { phone ->
            phone.open()
            val request = phone.machine.socket.request
            assertEquals(
                "interaction-result-v1, context-compact-v1, merge-preview-v1, setup-rerun-v1, " +
                    "file-sizes-v1, mcp-form-fields-v1, cut-revision-v1, attachment-resume-v1",
                request.headers["X-Zeros-Client-Features"],
            )
            request.onProtocol?.invoke("zeros.cloud.v2")
            assertFailsWith<CloudFailure> { phone.link.request("git.mergePreview", json("{}")) }
            assertTrue(phone.received().isEmpty())
        }

    @Test
    fun `an operation gives its result`() =
        phone { phone ->
            phone.open()
            val answer =
                backgroundScope.async { phone.link.request("file.read", json("""{"path":"a.txt"}""")) }
            runCurrent()
            val asked = phone.received().single()
            assertEquals("WORKSPACE_REQUEST", asked.text("type"))
            assertEquals("file.read", asked.text("op"))
            assertEquals("""{"path":"a.txt"}""", asked["params"].toString())
            assertEquals("browser", asked.text("source"))
            phone.machine.result(asked, """{"kind":"text"}""")
            assertEquals("""{"kind":"text"}""", answer.await().toString())
        }

    @Test
    fun `two askers at once each get their own answer`() =
        phone { phone ->
            phone.open()
            val first = phone.ask()
            val second = phone.ask()
            val (one, two) = phone.received()
            assertNotEquals(one.text("id"), two.text("id"))
            phone.machine.result(two, "2")
            phone.machine.result(one, "1")
            assertEquals("1", first.now.getOrThrow())
            assertEquals("2", second.now.getOrThrow())
        }

    @Test
    fun `every other answer comes whole`() =
        phone { phone ->
            phone.open()
            val answer = phone.ask("AGENT_LIST_AGENTS")
            phone.machine.answer(phone.received().single(), "AGENT_AGENTS_LIST", """"agents":[]""")
            assertTrue(""""agents":[]""" in answer.now.getOrThrow())

            val nothing = phone.ask("ASK")
            phone.machine.result(phone.received().single(), "null")
            assertEquals("null", nothing.now.getOrThrow())
        }

    @Test
    fun `an error keeps the workspace's code, and its words out of the log`() =
        phone { phone ->
            phone.open()
            for (type in listOf("WORKSPACE_ERROR", "AGENT_ERROR")) {
                val answer = phone.ask()
                phone.machine.answer(
                    phone.received().single(),
                    type,
                    """"code":"VALIDATION_FAILED","message":"No file a.txt"""",
                )
                val failure = answer.now.failure
                assertEquals(Reason.Refused, failure.reason)
                assertEquals("VALIDATION_FAILED", failure.code)
                assertEquals("No file a.txt", failure.explanation)
                assertFalse("a.txt" in "$failure")
            }
        }

    @Test
    fun `an answer that comes too late, or twice, is nobody's`() =
        phone { phone ->
            phone.open()
            val heard = phone.listen()
            val before = heard.size
            val answer = phone.ask()
            val asked = phone.received().single()
            wait(9.seconds)
            assertTrue(answer.isMissing)
            wait(1.seconds)
            assertEquals(Reason.Unreachable, answer.now.failure.reason)

            phone.machine.result(asked, "1")
            phone.machine.result(asked, "1")
            runCurrent()
            assertEquals(before, heard.size)
            assertEquals(LinkState.Open, phone.state)

            val patient = phone.ask(timeout = 1.minutes)
            val next = phone.received().single()
            wait(59.seconds)
            phone.machine.result(next, "2")
            phone.machine.result(next, "3")
            assertEquals("2", patient.now.getOrThrow())
            assertEquals(before, heard.size)
        }

    @Test
    fun `a break ends what is asked, and nothing is asked twice`() =
        phone { phone ->
            phone.open()
            val answer = phone.ask("CHANGE", timeout = 1.minutes)
            phone.breaks(IOException())
            assertEquals(Reason.Unreachable, answer.now.failure.reason)
            wait(2.seconds)
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
            assertEquals(emptyList(), phone.received())
        }

    @Test
    fun `another process of the workspace doesn't answer what the last one was asked`() =
        phone { phone ->
            phone.open()
            val answer = phone.ask(timeout = 1.minutes)
            phone.ready("one")
            assertTrue(answer.isMissing)
            phone.ready("two")
            assertEquals(Reason.Unreachable, answer.now.failure.reason)
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `waits for a link that is being opened, but not forever`() =
        phone { phone ->
            phone.show()
            val early = phone.ask()
            wait(9.seconds)
            phone.ready()
            phone.machine.result(phone.received().single(), "1")
            assertEquals("1", early.now.getOrThrow())

            phone.breaks(IOException())
            val late = phone.ask()
            wait(9.seconds)
            assertTrue(late.isMissing)
            wait(1.seconds)
            assertEquals(Reason.Unreachable, late.now.failure.reason)
            phone.ready()
            assertEquals(emptyList(), phone.received())
        }

    @Test
    fun `asking opens a link that nobody else needs, for as long as it takes`() =
        phone { phone ->
            val answer = phone.ask(timeout = 1.minutes)
            assertEquals(LinkState.Opening, phone.state)
            phone.ready()
            wait(30.seconds)
            phone.machine.result(phone.received().single(), "1")
            assertEquals("1", answer.now.getOrThrow())
            wait(5.seconds)
            assertEquals(LinkState.Closed, phone.state)
        }

    @Test
    fun `an asker who leaves isn't waited for`() =
        phone { phone ->
            phone.open()
            val heard = phone.listen()
            val before = heard.size
            val answer = phone.ask()
            answer.leave()
            runCurrent()
            phone.machine.result(phone.received().single(), "1")
            runCurrent()
            assertEquals(before, heard.size)
        }

    @Test
    fun `nothing larger than the server takes is sent`() =
        phone { phone ->
            phone.open()
            val large = json("""{"text":"${"ü".repeat(2_100_000)}"}""")
            val failure = assertFailsWith<CloudFailure> { phone.link.ask("ASK", large) }
            assertEquals("too_large", failure.code)
            assertFailsWith<CloudFailure> { phone.link.send("SEND", large) }
            assertEquals(emptyList(), phone.received())
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `an answer that is too large fails at once, and only itself`() =
        phone { phone ->
            phone.open()
            val large = phone.ask()
            val small = phone.ask()
            val (one, two) = phone.received()
            phone.machine.result(one, "\"${"x".repeat(4 * 1024 * 1024)}\"")
            assertEquals(Reason.Unreadable, large.now.failure.reason)
            phone.machine.result(two, "2")
            assertEquals("2", small.now.getOrThrow())
        }

    @Test
    fun `the frame limit also counts multibyte words`() =
        phone { phone ->
            phone.open()
            val answer = phone.ask()
            phone.machine.result(phone.received().single(), "\"${"ü".repeat(2_100_000)}\"")
            assertEquals(Reason.Unreadable, answer.now.failure.reason)
        }

    @Test
    fun `what has no answer is sent, and its error is told to everyone`() =
        phone { phone ->
            phone.open()
            val heard = phone.listen()
            phone.link.send("AGENT_COMPACT", json("""{"id":"mine","sessionId":"s"}"""))
            val sent = phone.received().single()
            assertEquals("AGENT_COMPACT", sent.text("type"))
            assertEquals("mine", sent.text("id"))
            assertEquals("s", sent.text("sessionId"))
            phone.machine.answer(sent, "AGENT_ERROR", """"code":"VALIDATION_FAILED"""")
            runCurrent()
            assertEquals("mine", heard.last().fields.text("requestId"))

            phone.breaks(IOException())
            val failure = backgroundScope.async { runCatching { phone.link.send("AGENT_COMPACT", json("{}")) } }
            wait(10.seconds)
            assertEquals(Reason.Unreachable, (failure.await().exceptionOrNull() as CloudFailure).reason)
        }

    @Test
    fun `the end of the sign-in closes the link and ends what is asked`() =
        phone { phone ->
            phone.open()
            val answer = phone.ask(timeout = 1.minutes)
            phone.scope.cancel()
            runCurrent()
            assertEquals(LinkState.Closed, phone.state)
            assertFalse(phone.machine.socket.isOpen)
            assertEquals(Reason.Unreachable, answer.now.failure.reason)
            assertEquals(
                Reason.Unreachable,
                phone
                    .ask()
                    .now.failure.reason,
            )
            wait(20.minutes)
            assertEquals(1, phone.machine.asked.size)
        }
}
