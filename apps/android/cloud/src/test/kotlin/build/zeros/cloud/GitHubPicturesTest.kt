package build.zeros.cloud

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.io.IOException
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

class GitHubPicturesTest {
    private val server = MockWebServer()
    private val pictures by lazy { GitHubPictures(server.url("/")) { "elsewhere" !in it.encodedPath } }

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun answer(
        code: Int,
        body: String = "",
        location: String? = null,
    ) = server.enqueue(
        MockResponse
            .Builder()
            .code(code)
            .body(body)
            .addHeader("Set-Cookie", "a=b")
            .apply { if (location != null) addHeader("Location", location) }
            .build(),
    )

    @Test
    fun `reads the picture from where GitHub says it is, without a cookie`() =
        runBlocking {
            answer(302, location = "/u/1?s=120")
            answer(200, "picture")
            assertContentEquals("picture".encodeToByteArray(), pictures.read("example"))
            assertEquals("/example.png?size=120", server.takeRequest().target)
            val second = server.takeRequest()
            assertEquals("/u/1?s=120", second.target)
            assertNull(second.headers["Cookie"])
        }

    @Test
    fun `none, and one that is too large, is no picture`() =
        runBlocking {
            answer(404)
            assertNull(pictures.read("example"))
            answer(200, "x".repeat(1_000_001))
            assertNull(pictures.read("example"))
        }

    @Test
    fun `any other answer can be asked for again`(): Unit =
        runBlocking {
            answer(302, location = "/elsewhere")
            assertFailsWith<IOException> { pictures.read("example") }
            assertEquals(1, server.requestCount, "another server is never asked")
            answer(429)
            assertFailsWith<IOException> { pictures.read("example") }
        }

    @Test
    fun `a question that nobody waits for any more ends at once`(): Unit =
        runBlocking {
            // Nothing is ever answered to this one.
            val reading = launch(Dispatchers.Default) { pictures.read("example") }
            server.takeRequest()
            withTimeout(5.seconds) { reading.cancelAndJoin() }
        }

    @Test
    fun `a picture that is always elsewhere is given up`(): Unit =
        runBlocking {
            repeat(4) { answer(302, location = "/u/1") }
            assertFailsWith<IOException> { pictures.read("example") }
            assertEquals(4, server.requestCount)
        }

    @Test
    fun `only GitHub's own servers are asked`() {
        fun allows(url: String) = GitHubPictures.isGitHub(url.toHttpUrl())
        val allowed =
            listOf(
                "https://github.com/a.png",
                "https://avatars.githubusercontent.com/u/1",
                "http://github.com/a.png",
                "https://github.com.example.com/a.png",
                "https://githubusercontent.com/u/1",
                "https://avatars.githubusercontent.com:8443/u/1",
            ).map(::allows)
        assertEquals(listOf(true, true, false, false, false, false), allowed)
    }
}
