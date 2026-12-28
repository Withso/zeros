package build.zeros.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

class OkHttpStreamsTest {
    private val server = MockWebServer()
    private val transport = OkHttpTransport()

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun run(block: suspend () -> Unit) = runBlocking { withTimeout(20.seconds) { block() } }

    private fun request() = HttpRequest("GET", server.url("/stream").toString(), mapOf("Authorization" to "Bearer t"))

    private fun events(body: String) = MockResponse.Builder().addHeader("Content-Type", "text/event-stream").body(body)

    private fun messages(
        outgoing: Channel<String> = Channel(),
        subprotocol: String = "protocol",
    ) = transport.messages(request(), subprotocol, outgoing)

    @Test
    fun `gives the lines of a stream until the server ends it`() =
        run {
            server.enqueue(events("event: ready\r\ndata: {\"a\":\"ü\"}\n\n").build())
            assertEquals(listOf("event: ready", "data: {\"a\":\"ü\"}", ""), transport.lines(request()).toList())
            assertEquals("Bearer t", server.takeRequest().headers["Authorization"])
        }

    @Test
    fun `gives a line as soon as it is there, and hangs up when nobody wants more`() =
        run {
            server.enqueue(events("first\n" + "x".repeat(1_000)).throttleBody(6, 1, TimeUnit.HOURS).build())
            assertEquals("first", transport.lines(request()).first())
            server.enqueue(events("second\n").build())
            assertEquals("second", transport.lines(request()).first())
            // The first connection was given up, so the second request couldn't use it.
            assertEquals(0, server.takeRequest().exchangeIndex)
            assertEquals(0, server.takeRequest().exchangeIndex)
        }

    @Test
    fun `an answer that isn't a stream is a refusal`() =
        run {
            server.enqueue(MockResponse(code = 401, body = "{\"error\":\"unauthorized\"}"))
            val refused = assertFailsWith<StreamRefused> { transport.lines(request()).toList() }
            assertEquals(401, refused.response.status)
            assertEquals("{\"error\":\"unauthorized\"}", refused.response.body.decodeToString())
            server.enqueue(MockResponse(code = 200, body = "<html>"))
            assertFailsWith<StreamRefused> { transport.lines(request()).toList() }
        }

    @Test
    fun `a stream that breaks doesn't look finished`() =
        run {
            server.enqueue(events("first\nsecond\n").onResponseBody(SocketEffect.ShutdownConnection).build())
            assertFailsWith<IOException> { transport.lines(request()).toList() }
            server.enqueue(events("x".repeat(70_000) + "\n").build())
            assertFailsWith<IOException> { transport.lines(request()).toList() }
        }

    @Test
    fun `only labelled restarts explain a socket interruption`() =
        run {
            for ((code, reason) in listOf(
                1012 to "restarting",
                1013 to "relay_restarting",
                1012 to "",
                1013 to "busy",
            )) {
                val outgoing = Channel<String>(Channel.UNLIMITED)
                server.enqueue(socket(onMessage = { close(code, reason) }))
                outgoing.send("hello")
                val closed = assertFailsWith<SocketClosed> { messages(outgoing).collect {} }
                assertEquals(reason.endsWith("restarting"), closed.restarting)
            }
        }

    @Test
    fun `carries messages both ways and gives the code the server closed with`() =
        run {
            val outgoing = Channel<String>(Channel.UNLIMITED)
            server.enqueue(
                socket(
                    onMessage = { text ->
                        send("re: $text")
                        close(4002, "token_expired")
                    },
                ),
            )
            outgoing.send("hello")
            val received = mutableListOf<String>()
            val closed = assertFailsWith<SocketClosed> { messages(outgoing).collect { received += it } }
            assertEquals(4002, closed.code)
            assertEquals(listOf("re: hello"), received)
            val asked = server.takeRequest()
            assertEquals("protocol", asked.headers["Sec-WebSocket-Protocol"])
            assertEquals("Bearer t", asked.headers["Authorization"])
        }

    @Test
    fun `offers several subprotocols, of which the server takes one`() =
        run {
            server.enqueue(socket(onOpen = { send("open") }, takes = "protocol.quiet"))
            assertEquals("open", messages(subprotocol = "protocol, ticket.a-b_c, protocol.quiet").first())
            val asked = server.takeRequest()
            assertEquals(
                listOf("protocol, ticket.a-b_c, protocol.quiet"),
                asked.headers.values("Sec-WebSocket-Protocol"),
            )
        }

    @Test
    fun `a refused socket keeps the answer, and a lost one is a broken connection`() =
        run {
            server.enqueue(MockResponse(code = 426, body = "{\"error\":1}"))
            val refused = assertFailsWith<StreamRefused> { messages().toList() }
            assertEquals(426, refused.response.status)
            assertEquals("{\"error\":1}", refused.response.body.decodeToString())
            server.enqueue(socket(onOpen = { cancel() }))
            assertFailsWith<IOException> { messages().toList() }
        }

    @Test
    fun `closes the socket when nobody listens any more`() =
        run {
            val opened = Channel<Unit>(1)
            val closed = Channel<Int>(1)
            server.enqueue(socket(onOpen = { opened.trySend(Unit) }, onClosing = { closed.trySend(it) }))
            withContext(Dispatchers.IO) {
                val listening = launch { messages().toList() }
                opened.receive()
                listening.cancelAndJoin()
                assertEquals(1000, async { closed.receive() }.await())
            }
            assertNull(closed.tryReceive().getOrNull())
        }

    @Test
    fun `whoever leaves a stream hears nothing of its end`() =
        run {
            val opened = Channel<Unit>(1)
            server.enqueue(events("first\n" + "x".repeat(1_000)).throttleBody(6, 1, TimeUnit.HOURS).build())
            withContext(Dispatchers.IO) {
                val slow = SlowToLeave()
                val listening = launch(slow) { transport.lines(request()).collect { opened.send(Unit) } }
                opened.receive()
                slow.isLeaving = true
                listening.cancelAndJoin()
            }
        }

    @Test
    fun `whoever leaves a socket hears nothing of its end`() =
        run {
            val opened = Channel<WebSocket>(1)
            server.enqueue(socket(onOpen = { opened.trySend(this) }))
            withContext(Dispatchers.IO) {
                val slow = SlowToLeave()
                val listening = launch(slow) { messages().toList() }
                val socket = opened.receive()
                slow.meanwhile = { socket.close(1000, null) }
                slow.isLeaving = true
                listening.cancelAndJoin()
            }
        }

    /** The connection ends while the one who leaves is still on the way out, as on a busy computer. */
    private class SlowToLeave : CoroutineDispatcher() {
        @Volatile
        var isLeaving = false
        var meanwhile: () -> Unit = {}

        override fun dispatch(
            context: CoroutineContext,
            block: Runnable,
        ) {
            if (!isLeaving) return Dispatchers.IO.dispatch(context, block)
            block.run()
            meanwhile()
            Thread.sleep(200)
        }
    }

    private fun socket(
        onOpen: WebSocket.() -> Unit = {},
        onMessage: WebSocket.(String) -> Unit = {},
        onClosing: (Int) -> Unit = {},
        takes: String? = null,
    ): MockResponse {
        val listener =
            object : WebSocketListener() {
                override fun onOpen(
                    webSocket: WebSocket,
                    response: Response,
                ) = webSocket.onOpen()

                override fun onMessage(
                    webSocket: WebSocket,
                    text: String,
                ) = webSocket.onMessage(text)

                override fun onClosing(
                    webSocket: WebSocket,
                    code: Int,
                    reason: String,
                ) {
                    onClosing(code)
                    webSocket.close(code, reason)
                }
            }
        val answer = MockResponse.Builder().webSocketUpgrade(listener)
        takes?.let { answer.addHeader("Sec-WebSocket-Protocol", it) }
        return answer.build()
    }
}
