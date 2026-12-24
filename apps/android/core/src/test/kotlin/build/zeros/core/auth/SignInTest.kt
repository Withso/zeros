package build.zeros.core.auth

import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.FakeServer.Answer
import kotlinx.coroutines.test.runTest
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SignInTest {
    @Test
    fun `starts at the Alpha address with a new state and challenge each time`() =
        runTest {
            val session = Phone(this).launch()

            val first = URI(session.begin())
            val second = URI(session.begin(fresh = true))

            assertEquals("https://app-alpha.zeros.build/auth/android", first.toString().substringBefore("?"))
            assertTrue(Regex("state=zeros-android-alpha\\.[\\w-]{43}&code_challenge=[\\w-]{43}").matches(first.query))
            assertTrue(second.query.endsWith("&fresh=1"))
            assertNotEquals(first.query, second.query.removeSuffix("&fresh=1"))
        }

    @Test
    fun `signs in, saves the sign-in and opens the account`() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch()

            val me = phone.signIn(session)

            assertEquals(phone.account.accountId, me.user.id)
            assertEquals(SignInState.SignedIn(me, checked = true), session.state.value)
            assertEquals("android/alpha/1.2.3", phone.server.lastClient)
            assertEquals(listOf(phone.account), phone.accounts.opened)
            val record = requireNotNull(phone.vault.record)
            assertEquals("GoogleOAuth", record.active?.session?.method)
            assertEquals(Phone.START, record.active?.session?.since)
            assertNull(record.attempt)
            assertFalse("refresh_" in record.toString(), "a credential must not appear in text")
        }

    @Test
    fun `finishes after the system closed the app behind the browser`() =
        runTest {
            val phone = Phone(this)
            val callback = phone.callback(phone.launch().begin())

            val me = phone.launch().complete(callback)

            assertEquals(phone.account.accountId, me.user.id)
        }

    @Test
    fun `an address that doesn't answer the sign-in changes nothing`() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch()
            val callback = phone.callback(session.begin())
            val changes =
                listOf<(String) -> String>(
                    { it.replace("https://", "zeros-android-alpha://") },
                    { it.replace("https://", "http://") },
                    { it.replace("app-alpha.", "app.") },
                    { it.replace("zeros.build", "zeros.build:444") },
                    { it.replace("https://", "https://someone@") },
                    { it.replace("/callback", "/callback/more") },
                    { "$it#code=other" },
                    { it.dropLast(1) + if (it.endsWith("x")) "y" else "x" },
                    { "$it&state=other" },
                    { it.replace("code=one-time", "code=%") },
                    { it.substringBefore("?") },
                    { "" },
                )
            for (change in changes) assertFails(Reason.Callback) { session.complete(change(callback)) }
            assertEquals(emptyList(), phone.server.requests)

            assertEquals(phone.account.accountId, session.complete(callback).user.id)
        }

    @Test
    fun `an answer that makes no sense ends the sign-in`() =
        runTest {
            val phone = Phone(this)
            val changes =
                listOf<(String) -> String>(
                    { "$it&code=other" },
                    { "$it&error=access_denied" },
                    { it.replace("code=one-time", "code=") },
                    { it.replace("code=one-time", "error=") },
                    { it.replace("code=one-time", "code=" + "c".repeat(8_193)) },
                )
            for (change in changes) {
                val session = phone.launch()
                val callback = phone.callback(session.begin())
                assertFails(Reason.Callback) { session.complete(change(callback)) }
                assertFails(Reason.Callback) { session.complete(callback) }
            }
            assertEquals(emptyList(), phone.server.requests)
        }

    @Test
    fun `a sign-in the person cancelled or left for ten minutes never reaches the provider`() =
        runTest {
            val phone = Phone(this)
            val session = phone.launch()

            val cancelled = phone.callback(session.begin())
            session.cancel()
            assertFails(Reason.Callback) { session.complete(cancelled) }
            val old = phone.callback(session.begin())
            phone.skipped += 600
            assertFails(Reason.TimedOut) { session.complete(old) }
            val denied = phone.callback(session.begin(), answer = "error=access_denied&error_description=no")
            assertFails(Reason.ProviderDenied) { session.complete(denied) }

            assertEquals(emptyList(), phone.server.requests)
            assertNull(phone.vault.record)
        }

    @Test
    fun `keeps nothing when the exchange fails`() =
        runTest {
            val phone = Phone(this)
            val replies =
                mapOf(
                    Answer(503) to Reason.Unavailable,
                    Answer(429) to Reason.Unavailable,
                    Answer(400, """{"error":"invalid_grant"}""") to Reason.InvalidGrant,
                    Answer(401, """{"error":"invalid_client"}""") to Reason.Refused,
                    Answer(200, """{"unexpected":true}""") to Reason.Refused,
                )
            for ((reply, reason) in replies) {
                phone.server.answer(FakeServer.AUTHENTICATE, reply)
                assertFails(reason) { phone.signIn(phone.launch()) }
            }
            assertEquals(replies.size, phone.server.count(FakeServer.AUTHENTICATE), "a code is sent only once")
            assertNull(phone.vault.record)
        }

    @Test
    fun `ends the session when the server names someone else`() =
        runTest {
            val phone = Phone(this)
            phone.server.email = "other@example.invalid"

            assertFails(Reason.Binding) { phone.signIn(phone.launch()) }

            assertEquals(1, phone.server.revoked.size)
            assertNull(phone.vault.record)
        }

    @Test
    fun `an app the server doesn't accept yet keeps nothing and asks nothing more`() =
        runTest {
            val phone = Phone(this)
            val refusal = """{"error":{"code":"unauthorized","message":"Not enabled [AUTH_CLIENT_ID_REJECTED]"}}"""
            phone.server.answer(FakeServer.ME, Answer(401, refusal))

            assertFails(Reason.ClientDisabled) { phone.signIn(phone.launch()) }

            assertEquals(listOf(FakeServer.AUTHENTICATE, FakeServer.ME), phone.server.requests)
            assertNull(phone.vault.record)
        }

    @Test
    fun `an app that is too old keeps the sign-in for the version that replaces it`() =
        runTest {
            val phone = Phone(this)
            phone.server.answer(FakeServer.ME, Answer(426, """{"error":{"minimumVersion":"2.0.0"}}"""))
            val old = phone.launch()

            assertFails(Reason.UpgradeRequired) { phone.signIn(old) }

            val closed = old.state.value as SignInState.Closed
            assertEquals("2.0.0", closed.failure.minimumVersion)
            assertEquals(emptyList(), phone.server.revoked)
            val updated = phone.launch()
            assertTrue(updated.restore() is SignInState.SignedIn)
            assertEquals(
                "GoogleOAuth",
                phone.vault.record
                    ?.active
                    ?.session
                    ?.method,
            )
            assertNull(phone.vault.record?.unbound)
        }

    @Test
    fun `an app that is too old can still sign out`() =
        runTest {
            val phone = Phone(this)
            phone.server.answer(FakeServer.ME, Answer(426))
            val session = phone.launch()
            assertFails(Reason.UpgradeRequired) { phone.signIn(session) }

            assertEquals(SignOutResult.Revoked, session.signOut(SignOutScope.Current))

            assertEquals(SignInState.SignedOut(), session.state.value)
            assertNull(phone.vault.record)
            phone.signIn(session)
        }

    @Test
    fun `doesn't begin while someone is signed in`() =
        runTest {
            val phone = Phone(this)
            val session = phone.signedIn()

            assertFails(Reason.Busy) { session.begin() }
        }
}
