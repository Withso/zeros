package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.FakeServer.Answer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class RenewalTest {
    @Test
    fun `renews once for everyone who was refused`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            val before = phone.server.count(FakeServer.AUTHENTICATE)
            phone.server.answer(FakeServer.LIST, Answer(401), Answer(401), Answer(401))

            val replies = List(3) { async { phone.list(session) } }.awaitAll()

            assertTrue(replies.all { it.status == 200 })
            assertEquals(before + 1, phone.server.count(FakeServer.AUTHENTICATE))
        }

    @Test
    fun `a refusal that says the session is over isn't tried again`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.answer(FakeServer.LIST, Answer(401, """{"error":{"code":"session_revoked"}}"""))

            val error = assertFailsWith<HttpException> { phone.list(session) }

            assertEquals("session_revoked", error.code)
            assertEquals(1, phone.server.count(FakeServer.LIST))
            assertTrue(session.state.value is SignInState.SignedIn)

            phone.server.endEverySession()
            assertFailsWith<HttpException> { phone.list(session) }
            assertEquals(SignInState.SignedOut(true), session.state.value)
        }

    @Test
    fun `renews a minute before the token ends, and before a request after a long sleep`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            val before = phone.server.count(FakeServer.AUTHENTICATE)

            advanceTimeBy((FakeServer.LIFETIME - 61) * 1_000)
            assertEquals(before, phone.server.count(FakeServer.AUTHENTICATE))
            advanceTimeBy(2_000)
            assertEquals(before + 1, phone.server.count(FakeServer.AUTHENTICATE))

            phone.skipped += FakeServer.LIFETIME
            phone.list(session)
            assertEquals(before + 2, phone.server.count(FakeServer.AUTHENTICATE))
        }

    @Test
    fun `a renewed credential is saved even when the request that needed it is given up`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.skipped += FakeServer.LIFETIME
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.AUTHENTICATE] = gate
            val before =
                phone.vault.record
                    ?.active
                    ?.session
                    ?.refresh

            val request = launch { phone.list(session) }
            runCurrent()
            request.cancel()
            phone.server.held.clear()
            gate.complete(Unit)
            runCurrent()

            assertTrue(
                phone.vault.record
                    ?.active
                    ?.session
                    ?.refresh != before,
            )
            assertTrue(phone.launch().restore() is SignInState.SignedIn)
            assertEquals(0, phone.server.count(FakeServer.LIST))
        }

    @Test
    fun `a renewed credential the vault can't keep still works, and is saved once it can`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.vault.failingWrites = true
            repeat(2) {
                phone.skipped += FakeServer.LIFETIME
                assertEquals(200, phone.list(session).status)
            }
            phone.vault.failingWrites = false

            assertEquals(200, phone.list(session).status)

            assertTrue(phone.launch().restore() is SignInState.SignedIn)
        }

    @Test
    fun `a sign-out uses the credential the vault couldn't keep`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.vault.failingWrites = true
            phone.skipped += FakeServer.LIFETIME
            phone.list(session)
            phone.vault.failingWrites = false
            phone.skipped += FakeServer.LIFETIME

            assertEquals(SignOutResult.Revoked, session.signOut(SignOutScope.Current))

            assertEquals(1, phone.server.revoked.size)
        }

    @Test
    fun `a renewal that answers after the sign-in ended changes nothing`() =
        runTest {
            val refused = """{"error":{"code":"unauthorized","message":"Not enabled [AUTH_CLIENT_ID_REJECTED]"}}"""
            for (answer in listOf(null, Answer(503))) {
                val phone = Phone(this)
                val session = phone.signedIn()
                val list = CompletableDeferred<Unit>()
                phone.server.held[FakeServer.LIST] = list
                val late = async { runCatching { phone.list(session) }.exceptionOrNull() }
                runCurrent()
                phone.server.held.clear()
                val renewal = CompletableDeferred<Unit>()
                phone.server.held[FakeServer.AUTHENTICATE] = renewal
                answer?.let { phone.server.answer(FakeServer.AUTHENTICATE, it) }
                phone.skipped += FakeServer.LIFETIME
                val waiting = async { runCatching { phone.list(session) }.exceptionOrNull() }
                runCurrent()
                val renewals = phone.server.count(FakeServer.AUTHENTICATE)

                phone.server.answer(FakeServer.LIST, Answer(401, refused))
                list.complete(Unit)
                assertEquals(Reason.ClientDisabled, (late.await() as AuthFailure).reason)
                renewal.complete(Unit)

                assertEquals(Reason.SignedOut, (waiting.await() as AuthFailure).reason)
                assertEquals(renewals, phone.server.count(FakeServer.AUTHENTICATE))
                assertEquals(SignInState.SignedOut(), session.state.value)
                assertNull(phone.vault.record)
                assertTrue(phone.accounts.saved.isEmpty())
            }
        }

    @Test
    fun `waits as long as the provider asks, and at most three tries`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.skipped += FakeServer.LIFETIME
            val before = phone.server.count(FakeServer.AUTHENTICATE)
            val started = currentTime
            repeat(
                3,
            ) { phone.server.answer(FakeServer.AUTHENTICATE, Answer(429, headers = mapOf("retry-after" to "11"))) }

            assertFails(Reason.Unavailable) { phone.list(session) }

            assertEquals(before + 3, phone.server.count(FakeServer.AUTHENTICATE))
            assertEquals(22_000, currentTime - started)
            phone.server.answer(FakeServer.AUTHENTICATE, Answer(503, headers = mapOf("retry-after" to "601")))
            assertFails(Reason.Unavailable) { phone.list(session) }
            assertEquals(before + 4, phone.server.count(FakeServer.AUTHENTICATE))
            assertEquals(200, phone.list(session).status)
        }

    @Test
    fun `a session that names someone else is ended and erased`() =
        runTest {
            for (change in listOf<(FakeServer) -> Unit>({ it.wrongSubject = true }, { it.wrongSession = true })) {
                val phone = Phone(this)
                phone.signedIn()
                change(phone.server)

                assertEquals(SignInState.SignedOut(), phone.launch().restore())

                assertEquals(1, phone.server.revoked.size)
                assertTrue(phone.accounts.saved.isEmpty())
                assertNull(phone.vault.record)
            }
        }

    @Test
    fun `a request goes only to the server, and only as the person signed in`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            val sent = phone.server.requests.size

            for (url in listOf("https://api.zeros.build/v1/me", "https://api-alpha.zeros.build.example/v1/me")) {
                assertFails(Reason.Binding) { session.send(HttpRequest("GET", url), phone.account) }
            }
            val other = AccountKey("alpha", "22222222-2222-4222-8222-222222222222")
            val list = HttpRequest("GET", "https://api-alpha.zeros.build/v1/cloud-v2/workspaces")
            assertFails(Reason.Binding) { session.send(list, other) }

            assertEquals(sent, phone.server.requests.size)
        }

    @Test
    fun `an answer to an earlier sign-in never reaches the next one`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.LIST] = gate
            val late = async { runCatching { phone.list(session) }.exceptionOrNull() }
            runCurrent()
            phone.server.held.clear()
            session.signOut(SignOutScope.Current)
            phone.signIn(session)
            val renewals = phone.server.count(FakeServer.AUTHENTICATE)
            gate.complete(Unit)

            assertEquals(Reason.SignedOut, (late.await() as AuthFailure).reason)
            assertEquals(renewals, phone.server.count(FakeServer.AUTHENTICATE))
        }

    @Test
    fun `a server that wants a newer app stops every request until it is updated`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.answer(FakeServer.LIST, Answer(426, """{"error":{"minimumVersion":"2.0.0"}}"""))
            assertFails(Reason.UpgradeRequired) { phone.list(session) }
            val sent = phone.server.requests.size

            assertFails(Reason.UpgradeRequired) { phone.list(session) }
            advanceTimeBy(FakeServer.LIFETIME * 2_000)

            assertEquals(sent, phone.server.requests.size)
            assertTrue(session.state.value is SignInState.Closed)
            assertTrue(phone.launch().restore() is SignInState.SignedIn)
        }
}
