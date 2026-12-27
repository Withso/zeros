package build.zeros.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.ReplyTooLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

class OkHttpTransportTest {
    private val server = MockWebServer()
    private val transport = OkHttpTransport()

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    @Test
    fun `sends the request as it is and returns the reply as it is`() =
        runBlocking {
            server.enqueue(
                MockResponse
                    .Builder()
                    .code(426)
                    .addHeader("Retry-After", "7")
                    .addHeader("X-Two", "a")
                    .addHeader("X-Two", "b")
                    .body("{\"error\":1}")
                    .build(),
            )
            val headers = mapOf("Content-Type" to "application/json", "Authorization" to "Bearer t")
            val reply = transport.send(request("/v1/me?x=1", "POST", headers, "{}".encodeToByteArray()))

            val sent = server.takeRequest()
            assertEquals("POST", sent.method)
            assertEquals("/v1/me?x=1", sent.target)
            assertEquals("application/json", sent.headers["Content-Type"])
            assertEquals("Bearer t", sent.headers["Authorization"])
            assertEquals("{}", sent.body?.utf8())
            assertEquals(426, reply.status)
            assertEquals("7", reply.headers["retry-after"])
            assertEquals("a, b", reply.headers["x-two"])
            assertEquals("{\"error\":1}", reply.body.decodeToString())
        }

    @Test
    fun `gives up a reply that is too long for a phone`() =
        runBlocking {
            val most = 32 * 1024 * 1024
            server.enqueue(MockResponse(body = "x".repeat(most)))
            assertEquals(most, transport.send(request("/v1/me")).body.size)
            server.enqueue(MockResponse(body = "x".repeat(most + 1)))
            assertFailsWith<ReplyTooLong> { transport.send(request("/v1/me")) }
            Unit
        }

    @Test
    fun `returns a redirect instead of following it`() =
        runBlocking {
            server.enqueue(
                MockResponse
                    .Builder()
                    .code(302)
                    .addHeader("Location", server.url("/elsewhere").toString())
                    .build(),
            )
            assertEquals(302, transport.send(request("/")).status)
            assertEquals(1, server.requestCount)
        }

    @Test
    fun `keeps no cookies`() =
        runBlocking {
            server.enqueue(MockResponse.Builder().addHeader("Set-Cookie", "a=b").build())
            server.enqueue(MockResponse())
            transport.send(request("/"))
            transport.send(request("/"))
            server.takeRequest()
            assertNull(server.takeRequest().headers["Cookie"])
        }

    @Test
    fun `never sends a body twice by itself`() =
        runBlocking {
            // The server takes the second request and closes the connection without an answer.
            server.enqueue(MockResponse())
            server.enqueue(MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build())
            server.enqueue(MockResponse())
            transport.send(request("/warm"))
            assertFailsWith<IOException> { transport.send(request("/renew", "POST", body = ByteArray(3))) }
            assertEquals(2, server.requestCount)
        }

    @Test
    fun `a reply cut short is no reply`() =
        runBlocking {
            server.enqueue(
                MockResponse
                    .Builder()
                    .body("x".repeat(100_000))
                    .onResponseBody(SocketEffect.CloseSocket())
                    .build(),
            )
            assertFailsWith<IOException> { transport.send(request("/")) }
            Unit
        }

    @Test
    fun `stops a reply that is still arriving when the caller goes away`() =
        runBlocking {
            server.enqueue(
                MockResponse
                    .Builder()
                    .body("x".repeat(1_000))
                    .throttleBody(1, 1, TimeUnit.SECONDS)
                    .build(),
            )
            val sending = launch(Dispatchers.Default) { transport.send(request("/")) }
            assertNotNull(withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) })
            assertEquals(1, transport.client.dispatcher.runningCallsCount())
            sending.cancelAndJoin()
            withTimeout(5.seconds) { while (transport.client.dispatcher.runningCallsCount() > 0) delay(10) }
        }

    private fun request(
        path: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
    ) = HttpRequest(method, server.url(path).toString(), headers, body)
}
