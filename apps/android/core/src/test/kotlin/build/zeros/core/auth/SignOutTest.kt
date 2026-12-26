package build.zeros.core.auth

import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.FakeServer.Answer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class SignOutTest {
    @Test
    fun `ends the session at the server and erases the account`() =
        runTest {
            for ((scope, name) in listOf(SignOutScope.Current to "current", SignOutScope.All to "all")) {
                val phone = Phone(this)
                val session = phone.signedIn()

                assertEquals(SignOutResult.Revoked, session.signOut(scope))

                assertEquals(listOf(name), phone.server.revoked.map { it.second })
                assertEquals(SignInState.SignedOut(), session.state.value)
                assertTrue(phone.accounts.saved.isEmpty())
                assertNull(phone.vault.record)
                assertFails(Reason.SignedOut) { phone.list(session) }
            }
        }

    @Test
    fun `renews a token that ended before it signs out`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.skipped += FakeServer.LIFETIME

            assertEquals(SignOutResult.Revoked, session.signOut(SignOutScope.Current))

            assertEquals(1, phone.server.count(FakeServer.REVOKE))
        }

    @Test
    fun `a sign-out nobody heard is sent at each launch until the server answers`() =
        runTest {
            for (scope in SignOutScope.entries) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.server.online = false

                assertEquals(SignOutResult.Owed, session.signOut(scope))
                assertEquals(SignInState.SignedOut(), session.state.value)
                assertTrue(phone.accounts.saved.isEmpty())

                phone.launch().run {
                    assertEquals(SignInState.SignedOut(), restore())
                    owedSent()
                }
                assertEquals(
                    1,
                    phone.vault.record
                        ?.owed
                        ?.size,
                )
                phone.server.online = true
                phone.server.answer(FakeServer.REVOKE, Answer(503))
                phone.launch().run {
                    restore()
                    owedSent()
                }
                assertEquals(
                    1,
                    phone.vault.record
                        ?.owed
                        ?.size,
                )
                phone.launch().run {
                    restore()
                    owedSent()
                }
                assertEquals(1, phone.server.revoked.size)
                assertNull(phone.vault.record)
            }
        }

    @Test
    fun `an answer that refuses the sign-out ends the tries`() =
        runTest {
            val refusals =
                listOf(
                    FakeServer.REVOKE to Answer(403),
                    FakeServer.REVOKE to Answer(400),
                    FakeServer.AUTHENTICATE to Answer(403),
                    FakeServer.AUTHENTICATE to Answer(400, """{"error":"invalid_grant"}"""),
                )
            for ((path, answer) in refusals) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.server.online = false
                session.signOut(SignOutScope.Current)
                phone.server.online = true
                phone.server.answer(path, answer)

                phone.launch().run {
                    restore()
                    owedSent()
                }

                assertNull(phone.vault.record)
            }
        }

    @Test
    fun `a launch never waits for a sign-out nobody heard`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.online = false
            session.signOut(SignOutScope.Current)
            phone.server.online = true
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.REVOKE] = gate

            val next = phone.launch()
            assertEquals(SignInState.SignedOut(), next.restore())
            runCurrent()
            assertEquals(1, phone.server.count(FakeServer.REVOKE))
            phone.signIn(next)

            gate.complete(Unit)
            next.owedSent()
            assertTrue(
                phone.vault.record
                    ?.owed
                    .orEmpty()
                    .isEmpty(),
            )
            assertEquals(200, phone.list(next).status)
        }

    @Test
    fun `a sign-out of every session goes before the sign-in it would end`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.online = false
            session.signOut(SignOutScope.All)
            phone.server.online = true

            phone.signIn(session)

            assertEquals(1, phone.server.revoked.size)
            assertEquals(200, phone.list(session).status)
            assertTrue(phone.launch().restore() is SignInState.SignedIn)
        }

    @Test
    fun `one still not heard goes before the next launch opens a sign-in it ends`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.online = false
            session.signOut(SignOutScope.All)
            phone.server.online = true
            phone.server.answer(FakeServer.REVOKE, Answer(503))
            phone.signIn(session)
            assertEquals(
                1,
                phone.vault.record
                    ?.owed
                    ?.size,
            )
            phone.server.requests.clear()

            assertEquals(SignInState.SignedOut(endedElsewhere = true), phone.launch().restore())

            assertEquals(listOf("all"), phone.server.revoked.map { it.second })
            val sent = listOf(FakeServer.AUTHENTICATE, FakeServer.REVOKE, FakeServer.AUTHENTICATE)
            assertEquals(sent, phone.server.requests)
            assertNull(phone.vault.record)
        }

    @Test
    fun `one that would end the sign-in never goes while it is used, only before it is checked`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.online = false
            session.signOut(SignOutScope.All)
            phone.server.online = true
            phone.server.answer(FakeServer.REVOKE, Answer(503), Answer(503))
            phone.accounts.saved[phone.account] = phone.signIn(session)
            val next = phone.launch()
            assertTrue(next.restore() is SignInState.SignedIn)
            next.owedSent()
            assertEquals(emptyList(), phone.server.revoked)

            phone.server.online = false
            val offline = phone.launch()
            assertTrue(offline.restore() is SignInState.SignedIn)
            phone.server.online = true

            assertFails(Reason.InvalidGrant) { offline.verify() }
            assertEquals(listOf("all"), phone.server.revoked.map { it.second })
        }

    @Test
    fun `a launch behind the browser leaves a sign-out of every session for later`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.server.online = false
            session.signOut(SignOutScope.All)
            phone.server.online = true
            phone.server.answer(FakeServer.REVOKE, Answer(503))
            val callback = phone.callback(session.begin())
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.REVOKE] = gate

            val next = phone.launch()
            assertEquals(SignInState.SignedOut(), next.restore())
            next.complete(callback)
            gate.complete(Unit)
            next.owedSent()

            assertEquals(200, phone.list(next).status)
            assertEquals(emptyList(), phone.server.revoked)
        }

    @Test
    fun `waits for a renewal under way and uses what it brings`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.skipped += FakeServer.LIFETIME
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.AUTHENTICATE] = gate
            val before = phone.server.count(FakeServer.AUTHENTICATE)
            val request = async { runCatching { phone.list(session) }.exceptionOrNull() }
            runCurrent()
            val result = async { session.signOut(SignOutScope.Current) }
            runCurrent()
            gate.complete(Unit)

            assertEquals(SignOutResult.Revoked, result.await())
            assertEquals(Reason.SignedOut, (request.await() as AuthFailure).reason)
            assertEquals(before + 1, phone.server.count(FakeServer.AUTHENTICATE))
            assertEquals(1, phone.server.revoked.size)
        }

    @Test
    fun `doesn't wait until a renewal may be tried again`() =
        runTest {
            val busy = Answer(429, headers = mapOf("retry-after" to "600"))
            for (sleeping in listOf(true, false)) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.skipped += FakeServer.LIFETIME
                phone.server.answer(FakeServer.AUTHENTICATE, busy)
                val gate = CompletableDeferred<Unit>()
                if (!sleeping) phone.server.held[FakeServer.AUTHENTICATE] = gate
                val request = async { runCatching { phone.list(session) }.exceptionOrNull() }
                runCurrent()
                phone.server.held.clear()
                val started = currentTime

                val result = async { session.signOut(SignOutScope.Current) }
                runCurrent()
                gate.complete(Unit)

                assertEquals(SignOutResult.Revoked, result.await())
                assertEquals(Reason.SignedOut, (request.await() as AuthFailure).reason)
                assertEquals(started, currentTime)
            }
        }

    @Test
    fun `a check that comes in while signing out doesn't bring the sign-in back`() =
        runTest {
            for (check in listOf<suspend (Phone, AuthSession) -> Unit>(
                { _, session -> session.verify() },
                { phone, session -> phone.list(session) },
            )) {
                val phone = Phone(this)
                phone.signedIn()
                phone.server.online = false
                val session = phone.launch()
                session.restore()
                phone.server.online = true
                val gate = CompletableDeferred<Unit>()
                phone.server.held[FakeServer.AUTHENTICATE] = gate
                val before = phone.server.count(FakeServer.AUTHENTICATE)
                val result = async { session.signOut(SignOutScope.Current) }
                runCurrent()
                val checking = async { runCatching { check(phone, session) }.exceptionOrNull() }
                runCurrent()
                gate.complete(Unit)

                assertEquals(SignOutResult.Revoked, result.await())
                assertEquals(Reason.SignedOut, (checking.await() as AuthFailure).reason)
                assertEquals(before + 1, phone.server.count(FakeServer.AUTHENTICATE))
                assertEquals(SignInState.SignedOut(), session.state.value)
                assertEquals(1, phone.server.revoked.size)
            }
        }

    @Test
    fun `a request waiting for an owed sign-out stops when the person signs out`() =
        runTest {
            val phone = Phone(this)
            val first = phone.signedIn()
            phone.server.online = false
            first.signOut(SignOutScope.All)
            phone.server.online = true
            phone.server.answer(FakeServer.REVOKE, Answer(503))
            phone.accounts.saved[phone.account] = phone.signIn(first)
            phone.server.online = false
            val session = phone.launch()
            session.restore()
            phone.server.online = true
            val gate = CompletableDeferred<Unit>()
            phone.server.held[FakeServer.REVOKE] = gate
            val request = async { runCatching { phone.list(session) }.exceptionOrNull() }
            runCurrent()
            val result = async { session.signOut(SignOutScope.Current) }
            runCurrent()
            gate.complete(Unit)

            result.await()
            assertEquals(Reason.SignedOut, (request.await() as AuthFailure).reason)
            assertEquals(SignInState.SignedOut(), session.state.value)
        }

    @Test
    fun `no failed read lets a sign-in go before the sign-out that would end it`() =
        runTest {
            for (read in 0..12) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.server.online = false
                session.signOut(SignOutScope.All)
                phone.server.online = true
                phone.vault.failingRead = read

                val signedIn = runCatching { phone.signIn(session) }.isSuccess
                phone.vault.failingRead = null

                if (signedIn) {
                    phone.launch().run {
                        restore()
                        owedSent()
                    }
                    assertTrue(phone.launch().restore() is SignInState.SignedIn, "after a failure of read $read")
                }
            }
        }

    @Test
    fun `signs out without a connection from what is saved`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.online = false
            val session = phone.launch()
            session.restore()

            assertEquals(SignOutResult.Owed, session.signOut(SignOutScope.Current))

            assertEquals(SignInState.SignedOut(), session.state.value)
            assertNull(phone.vault.record?.active)
        }

    @Test
    fun `a session that had already ended counts as signed out here, not everywhere`() =
        runTest {
            for ((scope, result) in listOf(
                SignOutScope.Current to SignOutResult.Revoked,
                SignOutScope.All to SignOutResult.Refused,
            )) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.server.endEverySession()
                phone.skipped += FakeServer.LIFETIME

                assertEquals(result, session.signOut(scope))

                assertNull(phone.vault.record)
            }
        }

    @Test
    fun `a vault that can't be written still signs out`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()
            phone.vault.failingWrites = true

            assertFails(Reason.Storage) { session.signOut(SignOutScope.Current) }

            assertEquals(1, phone.server.revoked.size)
            assertEquals(SignInState.SignedOut(), session.state.value)
            assertTrue(phone.accounts.saved.isEmpty())
        }
}
