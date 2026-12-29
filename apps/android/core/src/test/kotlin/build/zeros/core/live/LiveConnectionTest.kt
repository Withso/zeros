package build.zeros.core.live

import build.zeros.core.HttpResponse
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.FakeServer
import build.zeros.core.auth.Phone
import build.zeros.core.auth.SignInState
import build.zeros.core.auth.SignOutScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val API = "https://api-alpha.zeros.build"
private const val SOCKET = "wss://api-alpha.zeros.build/v2/cloud/account-stream"
private const val ORGANIZATION = "22222222-2222-4222-8222-222222222222"
private const val ONE = "44444444-4444-4444-8444-44444444444a"
private const val TWO = "66666666-6666-4666-8666-66666666666b"

@OptIn(ExperimentalCoroutinesApi::class)
class LiveConnectionTest {
    private class App(
        private val test: TestScope,
        val phone: Phone,
        val session: AuthSession,
    ) {
        val streams = FakeStreams()
        val notices = mutableListOf<LiveNotice>()
        val live = LiveConnection(session, phone.account, API, streams)
        lateinit var running: Job

        /** What the start said. [notices] has only what came later. */
        var started = emptyList<LiveNotice>()

        val events get() = streams.events.last()
        val socket get() = streams.sockets.last()

        fun run() {
            running = test.backgroundScope.launch { live.run { notices += it } }
            test.runCurrent()
            started = notices.toList()
            notices.clear()
        }

        fun ready(url: String = SOCKET) {
            events.event("ready", """{"cursor":7,"features":["account-stream-v1"],"accountStreamUrl":"$url"}""")
            test.runCurrent()
        }

        /** Connected, with the socket following [ONE] and [TWO]. */
        fun follow(features: String = "\"live-v1\"") {
            live.follow(listOf(ONE.uppercase(), TWO))
            run()
            ready()
            assertEquals("zeros.cloud.v2.account-stream.v1", socket.subprotocol)
            frame("""{"type":"ready","state":"live","features":[$features]}""")
        }

        fun frame(text: String) {
            socket.send(text)
            test.runCurrent()
        }

        fun answer(
            id: String,
            vararg workspaces: String,
            refused: String = "",
            more: Boolean = false,
        ) = frame(
            """{"type":"subscribed","id":"$id","more":$more,"refused":[$refused],"workspaces":[${workspaces.joinToString()}]}""",
        )
    }

    private suspend fun TestScope.app(): App {
        val phone = Phone(this)
        return App(this, phone, phone.signedIn())
    }

    private fun answer(
        workspace: String,
        chats: String?,
        receipts: Boolean = true,
    ) = """{"workspaceId":"$workspace","history":true,"receipts":$receipts,"chats":${chats?.let { "[$it]" }}}"""

    private fun chat(
        id: String,
        state: String? = null,
        revision: Int = 1,
    ): String {
        val live = state?.let { ""","live":{"revision":$revision,"state":"$it"}""" }.orEmpty()
        return """{"chatId":"$id","revision":4,"queueRevision":2$live}"""
    }

    private fun state(
        workspace: String,
        chat: String,
        state: String,
        revision: Int,
    ) = """{"type":"live","workspaceId":"$workspace","chatId":"$chat","revision":$revision,"state":"$state"}"""

    @Test
    fun `events start where the server is now and go on after the last one`() =
        runTest {
            val app = app()
            app.run()
            assertEquals("7", app.events.request.headers["Last-Event-ID"])
            assertEquals(listOf<LiveNotice>(LiveNotice.Everything), app.started)
            assertEquals("android/alpha/1.2.3", app.events.request.headers["X-Zeros-Client"])
            app.ready()
            app.events.event("heartbeat", "{}", id = 12)
            app.events.event("heartbeat", "{}")
            app.events.end()
            advanceTimeBy(5.seconds)

            assertEquals("12", app.events.request.headers["Last-Event-ID"])
            assertEquals(2, app.streams.events.size)
            assertEquals(1, app.phone.server.count(FakeServer.SNAPSHOT))
            assertEquals(emptyList(), app.notices)
        }

    @Test
    fun `a changed workspace is named, and one that is gone is removed`() =
        runTest {
            val app = app()
            app.run()

            fun change(payload: String) =
                app.events.event(
                    "organization.data_changed",
                    """{"organizationId":"$ORGANIZATION","payload":$payload}""",
                    8,
                )
            change("""{"resource":"cloud_workspace","workspaceId":"$ONE","change":"document"}""")
            change("""{"resource":"cloud_workspace","workspaceId":"$ONE","change":"pull_request","detail":false}""")
            change("""{"resource":"project","change":"document"}""")
            app.events.event("workspace.authorization_changed", """{"workspaceId":"$ONE"}""")
            change("""{"resource":"cloud_workspace","workspaceId":"$TWO","change":"deleted"}""")
            app.events.event(
                "workspace.authorization_changed",
                """{"organizationId":"$ORGANIZATION","workspaceId":"$TWO","payload":{}}""",
                9,
            )
            runCurrent()

            assertEquals(
                listOf(
                    LiveNotice.WorkspaceChanged(ORGANIZATION, ONE),
                    LiveNotice.WorkspaceRemoved(TWO),
                    LiveNotice.WorkspaceChanged(ORGANIZATION, TWO),
                ),
                app.notices,
            )
        }

    @Test
    fun `everything is read again only when it is known from where on changes are told`() =
        runTest {
            val app = app()
            app.phone.server.online = false
            app.run()
            advanceTimeBy(5.minutes)
            assertEquals(emptyList(), app.started + app.notices)

            app.phone.server.online = true
            app.live.retry()
            runCurrent()
            assertEquals("7", app.events.request.headers["Last-Event-ID"])
            assertEquals(listOf<LiveNotice>(LiveNotice.Everything), app.notices)
        }

    @Test
    fun `it is away while it lacks a connection it had, but not for a socket the server doesn't offer`() =
        runTest {
            val app = app()
            app.run()
            assertFalse(app.live.isAway.value)
            app.ready()
            assertTrue(app.live.isAway.value)
            app.frame("""{"type":"ready","state":"live","features":["live-v1"]}""")
            assertFalse(app.live.isAway.value)
            app.socket.end()
            runCurrent()
            assertTrue(app.live.isAway.value)
            app.running.cancel()
            app.run()
            assertTrue(app.live.isAway.value, "on screen again, it is still without them")

            val without = app()
            without.run()
            without.events.event("ready", """{"cursor":7,"features":[]}""")
            runCurrent()
            assertFalse(without.live.isAway.value)
            without.running.cancel()
            runCurrent()
            assertFalse(without.live.isAway.value, "a stopped connection misses nothing")
        }

    @Test
    fun `a connection that comes back during a try starts the next one at once`() =
        runTest {
            val app = app()
            app.run()
            app.live.retry()
            app.events.end(IOException())
            runCurrent()
            assertEquals(2, app.streams.events.size)

            app.events.end(IOException())
            runCurrent()
            assertEquals(2, app.streams.events.size)
            app.live.retry()
            runCurrent()
            assertEquals(3, app.streams.events.size)

            app.live.retry()
            advanceTimeBy(2.minutes)
            app.events.end(IOException())
            runCurrent()
            assertEquals(3, app.streams.events.size)
        }

    @Test
    fun `a stopped connection goes on where it was`() =
        runTest {
            val app = app()
            app.run()
            app.events.event("heartbeat", "{}", id = 20)
            runCurrent()
            app.running.cancel()
            runCurrent()
            assertFalse(app.events.isOpen)

            app.run()
            assertEquals("20", app.events.request.headers["Last-Event-ID"])
            assertEquals(emptyList(), app.started)
        }

    @Test
    fun `tries again less and less often until a connection lasts`() =
        runTest {
            val app = app()
            repeat(20) { app.streams.refusals += IOException() }
            app.run()
            advanceTimeBy(10.minutes)
            val tries = app.streams.events.size
            assertTrue(tries in 12..18, "$tries tries")

            app.streams.refusals.clear()
            advanceTimeBy(3.minutes)
            assertTrue(app.events.isOpen)
            val opened = app.streams.events.size
            app.events.end()
            advanceTimeBy(3.seconds)
            assertEquals(opened + 1, app.streams.events.size)
        }

    @Test
    fun `a changed access reads the account again before the event counts`() =
        runTest {
            val app = app()
            app.run()
            val before = app.phone.server.count(FakeServer.ME)
            app.phone.server.answer(FakeServer.ME, FakeServer.Answer(503))
            app.events.event("organization.authorization_changed", "{}", id = 30)
            advanceTimeBy(5.seconds)
            assertEquals("7", app.events.request.headers["Last-Event-ID"])
            assertEquals(emptyList(), app.notices)

            app.phone.server.answer(
                FakeServer.ME,
                FakeServer.Answer(
                    200,
                    app.phone.server
                        .me()
                        .replace("Fixture@example.invalid", "new@example.invalid"),
                ),
            )
            app.events.event("organization.authorization_changed", "{}", id = 30)
            runCurrent()
            assertEquals(before + 2, app.phone.server.count(FakeServer.ME))
            val state = app.session.state.value as SignInState.SignedIn
            assertEquals("new@example.invalid", state.me.user.email)
            assertEquals(state.me, app.phone.accounts.saved[app.phone.account])
            assertEquals(listOf<LiveNotice>(LiveNotice.Everything), app.notices)

            val other =
                app.phone.server
                    .me()
                    .replace(app.phone.server.account, "someone else")
            app.phone.server.answer(FakeServer.ME, FakeServer.Answer(200, other))
            app.events.event("account.authorization_changed", "{}")
            runCurrent()
            assertEquals(state, app.session.state.value)
        }

    @Test
    fun `a change of the organization itself reads the account again`() =
        runTest {
            val app = app()
            app.run()
            val before = app.phone.server.count(FakeServer.ME)
            app.events.event(
                "organization.data_changed",
                """{"organizationId":"$ORGANIZATION","payload":{"reason":"zeros_organization_updated"}}""",
            )
            app.events.event(
                "organization.data_changed",
                """{"organizationId":"$ORGANIZATION","payload":{"resource":"project"}}""",
            )
            runCurrent()
            assertEquals(before + 1, app.phone.server.count(FakeServer.ME))
            assertEquals(emptyList(), app.notices)
        }

    @Test
    fun `a sign-out ends the connections, and an answer that comes later saves nothing`() =
        runTest {
            val app = app()
            app.follow()
            val answer = CompletableDeferred<Unit>()
            app.phone.server.held[FakeServer.ME] = answer
            app.events.event("organization.authorization_changed", "{}")
            runCurrent()
            app.session.signOut(SignOutScope.Current)
            runCurrent()
            assertTrue(app.running.isCompleted)
            assertFalse(app.events.isOpen || app.socket.isOpen)
            answer.complete(Unit)
            runCurrent()
            assertEquals(SignInState.SignedOut(), app.session.state.value)
            assertEquals(emptyMap(), app.phone.accounts.saved)
        }

    @Test
    fun `a sign-in the server ended is found when a connection opens`() =
        runTest {
            val refusal = HttpResponse(401, emptyMap(), "{}".encodeToByteArray())
            val app = app()
            app.streams.refusals += StreamRefused(refusal)
            app.run()
            assertTrue(app.session.state.value is SignInState.SignedIn)

            app.phone.server.endEverySession()
            app.streams.refusals += StreamRefused(refusal)
            advanceTimeBy(5.seconds)
            assertEquals(SignInState.SignedOut(true), app.session.state.value)

            val unopened = app()
            unopened.phone.server.endEverySession()
            unopened.run()
            assertEquals(SignInState.SignedOut(true), unopened.session.state.value)
            assertEquals(emptyList(), unopened.streams.events)
        }

    @Test
    fun `a revocation counts only when the server confirms it with a newer token`() =
        runTest {
            val app = app()
            app.follow()
            app.events.event("session.revoked", "{}")
            runCurrent()
            assertTrue(app.session.state.value is SignInState.SignedIn)
            app.socket.end(SocketClosed(4001))
            advanceTimeBy(5.seconds)
            assertTrue(app.session.state.value is SignInState.SignedIn)
            assertTrue(app.socket.isOpen)

            app.phone.server.endEverySession()
            app.socket.end(SocketClosed(4001))
            runCurrent()
            assertEquals(SignInState.SignedOut(true), app.session.state.value)
            advanceTimeBy(5.minutes)
            assertEquals(2, app.streams.sockets.size)
        }

    @Test
    fun `a revocation of an earlier sign-in doesn't end the next one`() =
        runTest {
            val app = app()
            app.follow()
            val answer = CompletableDeferred<Unit>()
            app.phone.server.held[FakeServer.SNAPSHOT] = answer
            app.socket.end(SocketClosed(4001))
            runCurrent()
            app.session.signOut(SignOutScope.Current)
            app.phone.signIn(app.session)
            answer.complete(Unit)
            runCurrent()
            assertTrue(app.session.state.value is SignInState.SignedIn)
        }

    @Test
    fun `an app the server no longer accepts stops`() =
        runTest {
            val app = app()
            app.streams.refusals += StreamRefused(HttpResponse(426, emptyMap(), "{}".encodeToByteArray()))
            app.run()
            assertTrue(app.session.state.value is SignInState.Closed)
            assertTrue(app.running.isCompleted)
        }

    @Test
    fun `the socket opens only at the server's own address`() =
        runTest {
            val app = app()
            app.run()
            for (url in listOf(
                "wss://realtime-alpha.zeros.build/v2/cloud/account-stream",
                "ws://api-alpha.zeros.build/v2/cloud/account-stream",
                "wss://api-alpha.zeros.build@example.com/v2/cloud/account-stream",
            )) {
                app.ready(url)
            }
            assertEquals(emptyList(), app.streams.sockets)

            app.ready()
            assertEquals(SOCKET, app.socket.request.url)
            assertTrue(
                app.socket.request.headers
                    .getValue("Authorization")
                    .startsWith("Bearer header."),
            )
            app.events.event("ready", """{"cursor":7,"features":[],"accountStreamUrl":"$SOCKET"}""")
            runCurrent()
            assertFalse(app.socket.isOpen)
        }

    @Test
    fun `a session is known only with the last page of its workspace's answer`() =
        runTest {
            val app = app()
            app.follow()
            val request = app.socket.received().single()
            assertEquals("subscribe", request.text("type"))
            assertEquals("true", request.text("live"))
            assertEquals(JsonArray(listOf(JsonPrimitive(ONE), JsonPrimitive(TWO))), request["workspaces"])

            app.answer("1", answer(ONE, chat("a", "working", revision = 7)), more = true)
            app.frame(state(ONE, "b", "waiting", revision = 3))
            assertEquals(emptyMap(), app.live.turns.value)

            app.answer("1", answer(ONE, "${chat("b")},${chat("c")}"), answer(TWO, ""))
            val turns = mapOf("a" to LiveState.Working, "b" to LiveState.Waiting)
            assertEquals(mapOf(ONE to turns, TWO to emptyMap()), app.live.turns.value)

            app.frame(state(ONE, "a", "idle", revision = 6))
            assertEquals(turns, app.live.turns.value[ONE])
            app.frame(state(ONE.uppercase(), "a", "idle", revision = 8))
            assertEquals(mapOf("b" to LiveState.Waiting), app.live.turns.value[ONE])
            app.frame(state(ONE, "b", "a new state", revision = 9))
            assertEquals(setOf(TWO), app.live.turns.value.keys)
            app.frame(state(ONE, "b", "idle", revision = 10))
            assertEquals(emptyMap(), app.live.turns.value[ONE])
        }

    @Test
    fun `what the server doesn't say is not known`() =
        runTest {
            val app = app()
            app.follow()
            app.answer("1", answer(ONE, null), answer(TWO, "", receipts = false))
            assertEquals(emptyMap(), app.live.turns.value)

            val silent = app()
            silent.follow()
            silent.answer("1")
            assertEquals(emptyMap(), silent.live.turns.value)

            val old = app()
            old.follow(features = "")
            assertNull(old.socket.received().single()["live"])
            old.answer("1", answer(ONE, ""), answer(TWO, ""))
            assertEquals(emptyMap(), old.live.turns.value)
        }

    @Test
    fun `nothing is known while the server pauses, and all is asked again when it starts over`() =
        runTest {
            val app = app()
            app.follow()
            app.answer("1", answer(ONE, chat("a", "working")), answer(TWO, ""))
            assertEquals(setOf(ONE, TWO), app.live.turns.value.keys)
            app.frame("""{"type":"state","state":"paused"}""")
            assertEquals(emptyMap(), app.live.turns.value)

            app.socket.received()
            app.frame("""{"type":"state","state":"resync"}""")
            advanceTimeBy(3.seconds)
            assertEquals(
                "2",
                app.socket
                    .received()
                    .single()
                    .text("id"),
            )
            app.answer("1", answer(ONE, chat("a", "working")))
            assertEquals(emptyMap(), app.live.turns.value)
            app.answer("2", answer(ONE, ""), answer(TWO, ""))
            assertEquals(mapOf(ONE to emptyMap(), TWO to emptyMap<String, LiveState>()), app.live.turns.value)

            app.socket.end(IOException())
            runCurrent()
            assertEquals(emptyMap(), app.live.turns.value)
        }

    @Test
    fun `a workspace the server takes away is asked for again only with another set`() =
        runTest {
            val app = app()
            app.follow()
            app.answer("1", answer(ONE, chat("a", "working")), refused = "\"$TWO\"")
            app.notices.clear()
            app.frame("""{"type":"removed","workspaceId":"${ONE.uppercase()}"}""")
            assertEquals(emptyMap(), app.live.turns.value)
            assertEquals(listOf<LiveNotice>(LiveNotice.WorkspaceRemoved(ONE.uppercase())), app.notices)
            app.socket.received()

            app.live.follow(listOf(TWO))
            advanceTimeBy(3.seconds)
            val request = app.socket.received().single()
            assertEquals(JsonArray(listOf(JsonPrimitive(TWO))), request["workspaces"])
        }

    @Test
    fun `it says how far the sessions of the followed workspaces are`() =
        runTest {
            val app = app()
            app.follow()
            app.answer("1", answer(ONE, chat("a")), more = true)
            app.answer("1", answer(ONE, chat("b")), answer(TWO, null))
            app.frame("""{"type":"messages","workspaceId":"$ONE","chatId":"a","revision":5}""")
            assertEquals(
                listOf<LiveNotice>(
                    LiveNotice.ChatsChanged(ONE, mapOf("a" to 4L)),
                    LiveNotice.ChatsChanged(ONE, mapOf("b" to 4L)),
                    LiveNotice.ChatsChanged(TWO, null),
                    LiveNotice.ChatsChanged(ONE, mapOf("a" to 5L)),
                ),
                app.notices,
            )

            app.notices.clear()
            app.answer("7", answer(ONE, chat("a")))
            app.answer("1", answer(TWO, chat("a")).replace("\"history\":true", "\"history\":false"))
            assertEquals(emptyList(), app.notices, "an answer to nothing, and sessions that can't be read")
        }

    @Test
    fun `many changes stay within the requests the server allows`() =
        runTest {
            val app = app()
            app.follow()
            app.socket.received()
            repeat(120) { round ->
                app.live.follow(List(600) { "00000000-0000-4000-8000-%012d".format(it + round) })
                advanceTimeBy(500)
            }
            val sent = app.socket.received()
            assertTrue(sent.size in 10..30, "${sent.size} requests")
            assertTrue(sent.all { (it["workspaces"] as JsonArray).size <= 256 })
        }

    @Test
    fun `a socket that is about to expire gets a new token`() =
        runTest {
            val app = app()
            app.follow(features = "\"live-v1\",\"renew-v1\",\"reauth-v1\"")
            app.socket.received()
            app.frame("""{"type":"expiring","closesAt":1}""")
            val renewal = app.socket.received().single()
            assertEquals("reauthenticate", renewal.text("type"))
            assertNotEquals(app.socket.request.headers["Authorization"], "Bearer ${renewal.text("token")}")
            assertEquals(1, app.streams.sockets.size)

            app.frame("""{"type":"expiring","closesAt":2}""")
            val second = app.socket.received().single()
            assertNotEquals(renewal.text("token"), second.text("token"))

            app.socket.end(SocketClosed(4002))
            advanceTimeBy(3.seconds)
            assertEquals("Bearer ${second.text("token")}", app.socket.request.headers["Authorization"])
        }

    @Test
    fun `a refused token isn't used for the next socket`() =
        runTest {
            val app = app()
            app.follow()
            val first = app.socket.request.headers["Authorization"]
            app.frame("""{"type":"expiring","closesAt":1}""")
            assertEquals(1, app.socket.received().size)
            app.socket.end(SocketClosed(4002))
            advanceTimeBy(3.seconds)
            assertNotEquals(first, app.socket.request.headers["Authorization"])
        }

    @Test
    fun `a frame that can't be read opens a new socket`() =
        runTest {
            val app = app()
            app.follow()
            app.frame("""{"type":"topic.message","topic":"security"}""")
            assertTrue(app.socket.isOpen)
            for (broken in listOf("""{"type":"removed"}""", "{}", "not json")) {
                val before = app.streams.sockets.size
                app.frame(broken)
                advanceTimeBy(20.seconds)
                assertEquals(before + 1, app.streams.sockets.size, broken)
            }
        }
}
