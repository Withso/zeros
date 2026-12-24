package build.zeros.core.auth

import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.FakeServer.Answer
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class LaunchTest {
    @Test
    fun `without a saved sign-in nothing is asked`() =
        runTest {
            val phone = Phone(this)

            assertEquals(SignInState.SignedOut(), phone.launch().restore())

            assertEquals(emptyList(), phone.server.requests)
        }

    @Test
    fun `without a connection opens what is saved and checks it once the server answers`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.online = false
            val session = phone.launch()

            val state = session.restore() as SignInState.SignedIn

            assertEquals(false, state.checked)
            assertFails(Reason.Unavailable) { phone.list(session) }
            assertEquals(state, session.state.value)
            phone.server.online = true
            session.verify()
            assertEquals(SignInState.SignedIn(state.me, checked = true), session.state.value)
        }

    @Test
    fun `a request checks a sign-in opened without a connection`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.online = false
            val session = phone.launch()
            session.restore()
            phone.server.online = true

            assertEquals(200, phone.list(session).status)

            assertEquals(true, (session.state.value as SignInState.SignedIn).checked)
        }

    @Test
    fun `without a connection and without saved data stays closed until it is tried again`() =
        runTest {
            val phone = Phone(this)
            phone.signIn(phone.launch())
            phone.accounts.saved.clear()
            phone.server.online = false
            val session = phone.launch()

            assertEquals(Reason.Unavailable, (session.restore() as SignInState.Closed).failure.reason)

            phone.server.online = true
            assertTrue(session.restore() is SignInState.SignedIn)
        }

    @Test
    fun `a session that ended elsewhere signs out and erases the account`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.endEverySession()

            assertEquals(SignInState.SignedOut(endedElsewhere = true), phone.launch().restore())

            assertTrue(phone.accounts.saved.isEmpty())
            assertNull(phone.vault.record)
        }

    @Test
    fun `only a revocation the server confirms ends the sign-in`() =
        runTest {
            val revoked = Answer(401, """{"error":{"code":"session_revoked"}}""")
            val deleted = Answer(401, """{"error":{"code":"account_deleted"}}""")
            val cases =
                mapOf(
                    listOf(revoked, revoked) to true,
                    listOf(deleted) to true,
                    listOf(revoked, Answer(200)) to false,
                    listOf(revoked, Answer(503)) to false,
                    listOf(Answer(401)) to false,
                )
            for ((answers, ends) in cases) {
                val phone = Phone(this)
                phone.signedIn()
                phone.server.answer(FakeServer.ME, Answer(401))
                phone.server.answer(FakeServer.SNAPSHOT, *answers.toTypedArray())

                val state = phone.launch().restore()

                assertEquals(ends, state == SignInState.SignedOut(endedElsewhere = true), "$state")
                assertEquals(ends, phone.vault.record == null)
            }
        }

    @Test
    fun `a sign-in the server turned down stays closed without a connection too, until a check lets it in`() =
        runTest {
            val refusals =
                listOf<(FakeServer) -> Unit>(
                    { it.answer(FakeServer.AUTHENTICATE, Answer(403)) },
                    { it.answer(FakeServer.ME, Answer(403)) },
                    { it.answer(FakeServer.ME, Answer(200, """{"unexpected":true}""")) },
                )
            for (refuse in refusals) {
                val phone = Phone(this)
                phone.signedIn()
                refuse(phone.server)
                val session = phone.launch()
                assertEquals(Reason.Refused, (session.restore() as SignInState.Closed).failure.reason)

                phone.server.online = false
                assertTrue(session.restore() is SignInState.Closed)
                assertTrue(phone.launch().restore() is SignInState.Closed)

                phone.server.online = true
                assertTrue(phone.launch().restore() is SignInState.SignedIn)
                phone.server.online = false
                assertTrue(phone.launch().restore() is SignInState.SignedIn)
            }
        }

    @Test
    fun `a sign-in opened without a connection closes when the server turns it down`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.online = false
            val session = phone.launch()
            session.restore()
            phone.server.online = true
            phone.server.answer(FakeServer.AUTHENTICATE, Answer(403))

            assertFails(Reason.Refused) { phone.list(session) }

            assertTrue(session.state.value is SignInState.Closed)
            assertFails(Reason.SignedOut) { phone.list(session) }
        }

    @Test
    fun `an account that couldn't be erased is erased at the next launch, or before the next sign-in`() =
        runTest {
            for (launchAgain in listOf(true, false)) {
                val phone = Phone(this)
                val session = phone.signedIn()
                phone.accounts.failing = true
                assertFails(Reason.Storage) { session.signOut(SignOutScope.Current) }
                assertEquals(SignInState.SignedOut(), session.state.value)
                assertFails(Reason.Storage) { session.begin() }
                phone.accounts.failing = false

                if (launchAgain) phone.launch().restore() else session.begin()

                assertTrue(phone.accounts.saved.isEmpty())
            }
        }

    @Test
    fun `when the vault lost the sign-in, its account is erased too, and only then`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            val other = AccountKey("alpha", "22222222-2222-4222-8222-222222222222")
            phone.accounts.saved[other] = requireNotNull(phone.accounts.saved[phone.account])

            assertTrue(phone.launch().restore() is SignInState.SignedIn)
            assertEquals(setOf(phone.account), phone.accounts.saved.keys)
            phone.vault.write(null)
            assertEquals(SignInState.SignedOut(), phone.launch().restore())

            assertTrue(phone.accounts.saved.isEmpty())
        }

    @Test
    fun `saved data that can't be read doesn't hold up the launch`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.online = false
            phone.accounts.failing = true

            val state = phone.launch().restore()

            assertEquals(Reason.Unavailable, (state as SignInState.Closed).failure.reason)
        }

    @Test
    fun `a launch doesn't wait for a provider that is busy`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.server.answer(FakeServer.AUTHENTICATE, Answer(429, headers = mapOf("retry-after" to "600")))
            val started = currentTime

            assertEquals(false, (phone.launch().restore() as SignInState.SignedIn).checked)

            assertEquals(started, currentTime)
        }

    @Test
    fun `starting over works with a vault that never opens again`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.vault.broken = true
            val session = phone.launch()
            assertEquals(Reason.Storage, (session.restore() as SignInState.Closed).failure.reason)
            assertFails(Reason.Storage) { session.signOut(SignOutScope.Current) }

            session.startOver()

            assertEquals(SignInState.SignedOut(), session.state.value)
            assertTrue(phone.accounts.saved.isEmpty())
            phone.signIn(session)
        }

    @Test
    fun `a vault that can't be read closes the sign-in and loses nothing`() =
        runTest {
            val phone = Phone(this)
            phone.signedIn()
            phone.vault.failingRead = 0

            val state = phone.launch().restore()

            assertEquals(Reason.Storage, (state as SignInState.Closed).failure.reason)
            assertTrue(phone.launch().restore() is SignInState.SignedIn)
        }
}
