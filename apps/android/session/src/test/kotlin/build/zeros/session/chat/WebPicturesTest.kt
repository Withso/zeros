package build.zeros.session.chat

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

class WebPicturesTest {
    private val server = MockWebServer()
    private val open = MockWebServer()
    private val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()

    /** The app's own client, which knows the person at every server. */
    private val client: OkHttpClient by lazy {
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        OkHttpClient
            .Builder()
            .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
            .addInterceptor {
                it.proceed(
                    it
                        .request()
                        .newBuilder()
                        .header("Authorization", "key")
                        .build(),
                )
            }.addNetworkInterceptor {
                it.proceed(
                    it
                        .request()
                        .newBuilder()
                        .header("X-Key", "key")
                        .build(),
                )
            }.cookieJar(
                object : CookieJar {
                    override fun saveFromResponse(
                        url: HttpUrl,
                        cookies: List<Cookie>,
                    ) = Unit

                    override fun loadForRequest(url: HttpUrl): List<Cookie> =
                        listOf(
                            Cookie
                                .Builder()
                                .domain(url.host)
                                .name("a")
                                .value("b")
                                .build(),
                        )
                },
            ).build()
    }
    private val pictures by lazy { WebPictures(client) }

    @BeforeTest
    fun start() {
        val own = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        server.useHttps(own.sslSocketFactory())
        server.start()
        open.start()
    }

    @AfterTest
    fun stop() {
        server.close()
        open.close()
    }

    private fun MockWebServer.answer(
        code: Int = 200,
        body: String = "picture",
        location: HttpUrl? = null,
    ) = enqueue(
        MockResponse
            .Builder()
            .code(code)
            .body(body)
            .apply { if (location != null) addHeader("Location", location) }
            .build(),
    )

    private fun load(url: HttpUrl) = runBlocking { pictures.load(url) }

    @Test
    fun `gets a picture without telling who asks`() {
        server.answer()
        assertContentEquals("picture".encodeToByteArray(), load(server.url("/a.png?size=2")))
        val asked = server.takeRequest()
        assertEquals("/a.png?size=2", asked.target)
        for (name in listOf("Cookie", "Authorization", "X-Key")) assertNull(asked.headers[name], name)
    }

    @Test
    fun `pictures in agent answers still follow encrypted redirects`() {
        server.answer(302, location = server.url("/b.png"))
        server.answer()
        val sources = WorkspaceSources(null, null, null, pictures)
        val bytes = runBlocking { sources.bytes(server.url("/a.png").toString()) }
        assertContentEquals("picture".encodeToByteArray(), bytes)
        for (request in listOf(server.takeRequest(), server.takeRequest())) {
            for (name in listOf("Cookie", "Authorization", "X-Key")) assertNull(request.headers[name], name)
        }
        open.answer()
        server.answer(302, location = open.url("/c.png"))
        assertNull(runBlocking { sources.bytes(server.url("/a.png").toString()) })
        assertEquals(0, open.requestCount)
    }

    @Test
    fun `does not follow a redirect even to another encrypted address`() {
        server.answer(302, location = server.url("/b.png"))
        server.answer(404)
        val sources = WorkspaceSources(null, null, null, pictures)
        assertNull(runBlocking { sources.portrait(server.url("/a.png").toString()) })
        assertNull(runBlocking { sources.portrait(open.url("/a.png").toString()) })
        assertEquals(0, open.requestCount)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `never requests an unencrypted address`() {
        open.answer()
        server.answer(302, location = open.url("/b.png"))
        assertNull(load(server.url("/a.png")))
        assertNull(load(open.url("/b.png")))
        assertEquals(0, open.requestCount)
    }

    @Test
    fun `an error and a file that is too large are no picture`() {
        server.answer(404)
        assertNull(load(server.url("/a.png")))
        server.answer(body = "x".repeat(10_000_001))
        assertNull(load(server.url("/a.png")))
        server.answer(body = "x".repeat(10_000_000))
        assertEquals(10_000_000, load(server.url("/a.png"))?.size)
    }

    @Test
    fun `a server that can't be reached has no picture`() {
        val gone = server.url("/a.png")
        server.close()
        assertNull(load(gone))
    }

    @Test
    fun `a picture that nobody waits for any more isn't loaded`(): Unit =
        runBlocking {
            // Nothing is ever answered to this one.
            val loading = launch(Dispatchers.Default) { pictures.load(server.url("/a.png")) }
            server.takeRequest()
            withTimeout(5.seconds) { loading.cancelAndJoin() }
        }
}
