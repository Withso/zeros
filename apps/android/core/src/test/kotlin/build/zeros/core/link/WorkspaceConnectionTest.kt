package build.zeros.core.link

import build.zeros.core.CloudFailure.Reason
import build.zeros.core.HttpResponse
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.auth.AuthFailure
import build.zeros.core.link.FakeWorkspace.Companion.ticket
import build.zeros.core.link.LinkPhone.Companion.failure
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** When a link is open, and why it isn't. */
@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceConnectionTest {
    private fun phone(test: suspend TestScope.(LinkPhone) -> Unit) = runTest { test(LinkPhone(this)) }

    private fun TestScope.wait(time: Duration) {
        advanceTimeBy(time)
        runCurrent()
    }

    /** Right after a try: when the next one comes. */
    private fun TestScope.assertTriesAgainAfter(
        phone: LinkPhone,
        time: Duration,
    ) {
        val before = phone.machine.asked.size
        val start = currentTime
        while (phone.machine.asked.size == before && currentTime - start < 100_000) wait(STEP)
        assertEquals(before + 1, phone.machine.asked.size)
        val waited = (currentTime - start).milliseconds
        assertTrue(waited in time * 0.75 - STEP..time * 1.25 + STEP, "$waited instead of $time")
    }

    @Test
    fun `opens with a ticket that starts no machine, and says who it is once the workspace is ready`() =
        phone { phone ->
            assertEquals(LinkState.Closed, phone.state)
            assertEquals(0, phone.machine.asked.size)
            phone.show()

            assertEquals(LinkState.Opening, phone.state)
            val asked = phone.machine.asked.single()
            assertEquals("POST", asked.method)
            assertEquals(
                "https://api.example.com/v1/cloud-v2/workspaces/one/connect?wakePolicy=explicit",
                asked.url,
            )
            assertEquals("""{"wake":false}""", asked.body?.decodeToString())
            assertTrue("workspace-repositories-v1" in asked.headers.getValue("X-Zeros-Client-Features"))
            val socket = phone.machine.socket
            assertTrue("context-compact-v1" in socket.request.headers["X-Zeros-Client-Features"].orEmpty())
            assertEquals(FakeWorkspace.URL, socket.request.url)
            assertTrue("setup-rerun-v1" in socket.request.headers["X-Zeros-Client-Features"].orEmpty())
            assertTrue("interaction-result-v1" in socket.request.headers["X-Zeros-Client-Features"].orEmpty())
            assertEquals("zeros.cloud.v2, ticket.secret-1, zeros.cloud.v2.explicit-wake", socket.subprotocol)
            assertEquals(emptyList(), socket.received())

            phone.ready()
            assertEquals(LinkState.Open, phone.state)
            val greeting = socket.received().single()
            assertEquals("CONNECTED", greeting.text("type"))
            assertEquals("browser", greeting.text("source"))
            assertEquals("1766000000000", greeting.text("timestamp"))
            assertEquals("22", greeting.text("protocolVersion"))
            assertEquals("[]", greeting["capabilities"].toString())
            assertTrue(greeting.text("id").orEmpty().isNotEmpty())
        }

    @Test
    fun `a lost connection is opened again with a new ticket`() =
        phone { phone ->
            phone.open()
            phone.link.retry()
            phone.breaks(IOException())
            assertEquals(LinkState.Opening, phone.state)
            assertFalse(phone.machine.socket.isOpen)

            assertTriesAgainAfter(phone, 1.seconds)
            assertTrue(
                "ticket.secret-2" in
                    phone.machine.socket.subprotocol
                        .orEmpty(),
            )
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `tries less and less often, until it was open again`() =
        phone { phone ->
            phone.machine.refusal = 503 to "unavailable"
            phone.show()
            for (seconds in listOf(1, 2, 4, 8, 16, 32, 60, 60)) {
                assertEquals(LinkState.Opening, phone.state)
                assertTriesAgainAfter(phone, seconds.seconds)
            }
            phone.machine.refusal = null
            wait(75.seconds)
            phone.ready()
            phone.breaks(SocketClosed(1013))
            assertTriesAgainAfter(phone, 1.seconds)
        }

    @Test
    fun `what may pass is tried again`() =
        phone { phone ->
            phone.show()
            val passing =
                listOf(
                    IOException(),
                    SocketClosed(1011),
                    SocketClosed(4001),
                    refused(401),
                    refused(429),
                    refused(502),
                )
            for (cause in passing) {
                val before = phone.sockets
                phone.ready()
                phone.breaks(cause)
                assertEquals(LinkState.Opening, phone.state, "$cause")
                wait(1250.milliseconds)
                assertEquals(before + 1, phone.sockets, "$cause")
            }
            phone.breaks(IOException())
            phone.machine.reply = "<html>"
            wait(1250.milliseconds)
            assertEquals(LinkState.Opening, phone.state)
            phone.machine.reply = null
            wait(2500.milliseconds)
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `gives up a connection on which the workspace never gets ready`() =
        phone { phone ->
            phone.show()
            wait(74.seconds)
            assertEquals(1, phone.sockets)
            wait(2.seconds)
            assertFalse(
                phone.machine.streams.sockets
                    .first()
                    .isOpen,
            )
            wait(1.seconds)
            assertEquals(2, phone.sockets)
        }

    @Test
    fun `a workspace that sleeps is left asleep, and asked again later`() =
        phone { phone ->
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            phone.show()
            assertEquals(LinkState.Asleep, phone.state)
            assertEquals(
                "cloud_workspace_not_running",
                phone
                    .ask()
                    .now
                    .failure.code,
            )
            assertTriesAgainAfter(phone, 1.seconds)
            assertTriesAgainAfter(phone, 2.seconds)
            assertEquals(LinkState.Asleep, phone.state)
            assertTrue(phone.machine.asked.all { it.body?.decodeToString() == """{"wake":false}""" })
            assertEquals(0, phone.sockets)

            phone.machine.refusal = null
            assertTriesAgainAfter(phone, 4.seconds)
            assertEquals(LinkState.Opening, phone.state)
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `a workspace that starts to run is asked at once`() =
        phone { phone ->
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            phone.show()
            wait(20.minutes)
            phone.machine.refusal = null
            assertEquals(LinkState.Asleep, phone.state)
            phone.link.retry()
            runCurrent()
            assertEquals(LinkState.Opening, phone.state)
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `a workspace that starts to run while it is asked is asked once more`() =
        phone { phone ->
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            phone.machine.pause = {
                phone.machine.pause = {}
                phone.link.retry()
            }
            phone.show()
            assertEquals(2, phone.machine.asked.size)
        }

    @Test
    fun `a workspace that stops while the link is open is asleep, and an outage doesn't change that`() =
        phone { phone ->
            phone.open()
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            phone.breaks(SocketClosed(4009))
            assertEquals(LinkState.Asleep, phone.state)
            phone.machine.refusal = 503 to "unavailable"
            wait(1250.milliseconds)
            assertEquals(LinkState.Asleep, phone.state)
        }

    @Test
    fun `a workspace that failed is asleep, and connects once it runs again`() =
        phone { phone ->
            phone.machine.refusal = 409 to "workspace_unavailable"
            phone.show()
            wait(20.minutes)
            assertEquals(LinkState.Asleep, phone.state)
            phone.machine.refusal = null
            phone.link.retry()
            runCurrent()
            phone.ready()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `what the server turned down is not asked again, until a screen needs it anew`() =
        phone { phone ->
            for (refusal in listOf(404 to "not_found", 409 to "client_update_required", 400 to "invalid_request")) {
                phone.machine.refusal = refusal
                val before = phone.machine.asked.size
                val screen = phone.show()
                assertEquals(LinkState.Refused, phone.state)
                assertEquals(
                    refusal.second,
                    phone
                        .ask()
                        .now
                        .failure.code,
                )
                phone.link.retry()
                wait(20.minutes)
                assertEquals(LinkState.Refused, phone.state)
                assertEquals(before + 1, phone.machine.asked.size)
                screen.cancel()
                wait(6.seconds)
                assertEquals(LinkState.Closed, phone.state)
            }
            phone.machine.refusal = 404 to "not_found"
            phone.show()
            assertEquals(LinkState.Refused, phone.state)
            phone.machine.refusal = null
            phone.open()
            assertEquals(LinkState.Open, phone.state)
        }

    @Test
    fun `rights that change while it connects stop it only for a moment`() =
        phone { phone ->
            for (code in listOf("actor_changed", "actor_busy")) {
                phone.machine.refusal = 409 to code
                val screen = phone.show()
                assertEquals(LinkState.Opening, phone.state, code)
                phone.machine.refusal = null
                wait(1250.milliseconds)
                phone.ready()
                assertEquals(LinkState.Open, phone.state, code)
                screen.cancel()
                wait(6.seconds)
            }
        }

    @Test
    fun `an app that is too old for the workspace is refused`() =
        phone { phone ->
            phone.open()
            phone.say("""{"type":"CONNECTION_REJECTED","reason":"protocol-too-old","message":"Update"}""")
            assertEquals(LinkState.Refused, phone.state)
            assertEquals(
                "protocol-too-old",
                phone
                    .ask()
                    .now
                    .failure.code,
            )
            wait(20.minutes)
            assertEquals(1, phone.sockets)
        }

    @Test
    fun `a socket that the server refuses for good isn't tried again`() =
        phone { phone ->
            phone.show()
            phone.breaks(refused(404))
            assertEquals(LinkState.Refused, phone.state)
            assertEquals(
                404,
                phone
                    .ask()
                    .now
                    .failure.status,
            )
        }

    @Test
    fun `the ticket goes only to a safe address, and is never shown`() =
        phone { phone ->
            val unsafe =
                listOf(
                    ticket("secret", url = "ws://bridge.example.com/bridge"),
                    ticket("secret", url = "https://bridge.example.com/bridge"),
                    ticket("secret", url = "wss:///bridge"),
                    ticket("secret", url = "wss://bridge example"),
                    ticket("secret\\nmore"),
                    """{"url":"${FakeWorkspace.URL}","protocols":["ticket.secret"]}""",
                )
            for (reply in unsafe) {
                phone.machine.reply = reply
                val screen = phone.show()
                assertEquals(LinkState.Refused, phone.state, reply)
                val failure = phone.ask().now.failure
                assertEquals("invalid_ticket", failure.code)
                assertFalse("secret" in failure.stackTraceToString())
                screen.cancel()
                wait(6.seconds)
            }
            assertEquals(0, phone.sockets)
            assertFalse("secret" in "${LinkTicket(FakeWorkspace.URL, listOf("ticket.secret"))}")
        }

    @Test
    fun `the end of the sign-in is told as such`() =
        phone { phone ->
            phone.machine.pause = { throw AuthFailure(AuthFailure.Reason.SignedOut) }
            phone.show()
            assertEquals(LinkState.Refused, phone.state)
            assertEquals(
                Reason.SignIn,
                phone
                    .ask()
                    .now
                    .failure.reason,
            )
        }

    @Test
    fun `from one session to the next of a workspace the link stays, and closes after the last one`() =
        phone { phone ->
            val first = phone.open()
            val second = phone.show()
            first.cancel()
            wait(1.minutes)
            assertEquals(LinkState.Open, phone.state)
            second.cancel()
            wait(4.seconds)
            assertEquals(LinkState.Open, phone.state)
            val third = phone.show()
            wait(1.minutes)
            assertEquals(LinkState.Open, phone.state)
            assertEquals(1, phone.sockets)

            third.cancel()
            wait(5.seconds)
            assertEquals(LinkState.Closed, phone.state)
            assertFalse(phone.machine.socket.isOpen)
            wait(20.minutes)
            assertEquals(1, phone.machine.asked.size)

            phone.open()
            assertEquals(LinkState.Open, phone.state)
            assertEquals(2, phone.sockets)
        }

    @Test
    fun `nobody waits for a workspace whose screen is gone`() =
        phone { phone ->
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            phone.show().cancel()
            wait(5.seconds)
            assertEquals(LinkState.Closed, phone.state)
            val before = phone.machine.asked.size
            wait(20.minutes)
            assertEquals(before, phone.machine.asked.size)
        }

    @Test
    fun `what can't be understood breaks nothing`() =
        phone { phone ->
            phone.open()
            val heard = phone.listen()
            val odd =
                listOf(
                    "",
                    "null",
                    "[1]",
                    "{",
                    "{}",
                    """{"type":null}""",
                    """{"type":{}}""",
                    """{"type":"AGENT_SESSION_LOADED","requestId":7}""",
                    """{"type":"AGENT_QUESTION_REQUEST","questionId":[]}""",
                    """{"type":"AGENT_QUESTION_SETTLED"}""",
                    "[".repeat(100_000),
                    """{"type":"NEWER","requestId":"nobody's","more":1}""",
                )
            odd.forEach { phone.say(it) }
            assertEquals(LinkState.Open, phone.state)
            assertEquals("NEWER", heard.last().type)
            assertEquals("1", heard.last().fields.text("more"))
            assertEquals("NEWER", "${heard.last()}")
        }

    private fun refused(status: Int) = StreamRefused(HttpResponse(status, emptyMap(), ByteArray(0)))

    private companion object {
        val STEP = 10.milliseconds
    }
}
