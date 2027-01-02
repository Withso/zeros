package build.zeros.android

import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry.getInstrumentation
import build.zeros.core.auth.SignInState
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** Debug builds alone can use a server on the computer, and then ask nothing of Alpha. */
@RunWith(AndroidJUnit4::class)
class TestServerTest {
    private val app = getInstrumentation().targetContext.applicationContext as TestServerApp
    private val server = ServerSocket(0, 0, InetAddress.getByName("127.0.0.1"))

    /** Whom each request was for with its path, and the person who made it. */
    private val asked = CopyOnWriteArrayList<Pair<String, String?>>()

    private val answering =
        thread {
            try {
                while (true) {
                    server.accept().use { phone ->
                        val reply = answer(phone.inputStream.bufferedReader())
                        phone.outputStream.write(reply.encodeToByteArray())
                    }
                }
            } catch (_: SocketException) {
                // The test is over.
            }
        }

    @After
    fun stop() {
        open()
        server.close()
        answering.join()
    }

    private fun answer(request: BufferedReader): String {
        val target = request.readLine().split(' ')[1]
        val headers =
            generateSequence { request.readLine().ifEmpty { null } }
                .associate { it.substringBefore(": ").lowercase() to it.substringAfter(": ") }
        val body = CharArray(headers["content-length"]?.toInt() ?: 0).also { if (it.isNotEmpty()) request.read(it) }
        val path = target.substringBefore('?')
        val asks =
            target.substringAfter('?', "").split('&').associate {
                it.substringBefore('=') to
                    it.substringAfter('=')
            }
        val person =
            asks["person"] ?: CODE.find(String(body))?.groupValues?.get(1)
                ?: headers["authorization"]?.substringAfterLast('.')
        asked += headers["host"] + path to person
        if (path == "/auth/android") {
            val callback = "https://app-alpha.zeros.build/auth/android/callback"
            return reply("303 See Other", "", "Location: $callback?code=${asks["person"]}&state=${asks["state"]}\r\n")
        }
        return reply(
            "200 OK",
            when (path) {
                "/user_management/authenticate" -> tokens(String(body))
                "/v1/me" -> """{"user":{"id":"$person","email":"$person@example.test"},"organizations":[]}"""
                else -> "{}"
            },
        )
    }

    private fun reply(
        status: String,
        body: String,
        more: String = "",
    ) = "HTTP/1.1 $status\r\n${more}Connection: close\r\nContent-Length: ${body.length}\r\n\r\n$body"

    /** The code, the tokens and the account all carry the person's name, so mixing two of them up would show. */
    private fun tokens(request: String): String {
        val person = CODE.find(request)!!.groupValues[1]
        val client = BuildConfig.AUTH_CLIENT_ID
        val claims = """{"sub":"$person","sid":"$person","client_id":"$client","exp":$NEVER}"""
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(claims.encodeToByteArray())
        val user = """{"id":"$person","email":"$person@example.test","email_verified":true}"""
        return """{"access_token":"x.$payload.$person","refresh_token":"$person","user":$user}"""
    }

    private fun open(
        server: String? = null,
        person: String? = null,
    ) {
        val intent =
            Intent(app, TestServerActivity::class.java)
                .putExtra("server", server)
                .putExtra("person", person)
        ActivityScenario.launch<TestServerActivity>(intent).use {
            val end = System.nanoTime() + WAIT
            while (app.signedIn != person || app.testServer != server) {
                assertTrue("$person at $server: ${app.session.state.value}", System.nanoTime() < end)
                getInstrumentation().waitForIdleSync()
                Thread.sleep(20)
            }
        }
    }

    private val TestServerApp.signedIn get() = (session.state.value as? SignInState.SignedIn)?.me?.user?.id

    @Test
    fun everyRequestGoesToTheChosenServerUntilItIsLeft() {
        val address = "http://127.0.0.1:${server.localPort}"
        open(address, "ada")
        open(address, "ben")

        // An open main screen asks again for the account of someone without an organization. Only who asked counts.
        fun askedFor(request: String) = asked.filter { it.first == request }.map { it.second }.distinct()
        val both = listOf("ada", "ben")
        assertEquals(both, askedFor("app-alpha.zeros.build/auth/android"))
        assertEquals(both, askedFor("api.workos.com/user_management/authenticate"))
        assertEquals(both, askedFor("api-alpha.zeros.build/v1/me"))
        assertEquals("the first person signs out", listOf("ada"), askedFor("api-alpha.zeros.build/auth/android-revoke"))
    }

    private companion object {
        const val WAIT = 20_000_000_000L
        const val NEVER = 4_000_000_000L
        val CODE = """"code":"(\w+)"""".toRegex()
    }
}
