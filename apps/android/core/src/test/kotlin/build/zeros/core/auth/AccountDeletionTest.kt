package build.zeros.core.auth

import build.zeros.core.auth.AuthFailure.Reason
import build.zeros.core.auth.FakeServer.Answer
import build.zeros.core.auth.SignInFlow.Step
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

/** An account that waits for its deletion: a sign-in to it opens one screen, which can keep it. */
class AccountDeletionTest {
    private class App(
        test: TestScope,
    ) {
        val phone = Phone(test).apply { server.deletion = DAY }
        val server = phone.server
        val session = phone.launch()
        val flow = SignInFlow(session)

        /** Goes through the browser that the flow asks for. */
        suspend fun browse() {
            val open = assertIs<Step.Open>(flow.step.value)
            flow.opened(true)
            flow.answered(phone.callback(open.address))
        }

        suspend fun signIn() {
            flow.start()
            browse()
        }
    }

    private suspend fun TestScope.waiting() =
        App(this).also {
            it.session.restore()
            it.signIn()
            assertEquals(WAITING, it.session.state.value)
            assertEquals(Step.Idle, it.flow.step.value)
        }

    @Test
    fun `a sign-in says when the account goes, and saves nothing`() =
        runTest {
            val app = waiting()

            assertNull(app.phone.vault.record)
            assertEquals(emptyList(), app.phone.accounts.opened)
            assertEquals(emptyList(), app.server.revoked)
            assertEquals(SignInState.SignedOut(), app.phone.launch().restore())
        }

    @Test
    fun `keeps the account and opens it`() =
        runTest {
            val app = waiting()

            app.flow.restoreAccount()

            assertIs<SignInState.SignedIn>(app.session.state.value)
            assertEquals(Step.Idle, app.flow.step.value)
            assertEquals(
                "GoogleOAuth",
                app.phone.vault.record
                    ?.active
                    ?.session
                    ?.method,
            )
            assertEquals(emptyList(), app.server.revoked)
        }

    @Test
    fun `keeps it with a new token when the screen stood there for long`() =
        runTest {
            val app = waiting()
            app.phone.skipped += FakeServer.LIFETIME

            app.flow.restoreAccount()

            assertIs<SignInState.SignedIn>(app.session.state.value)
        }

    @Test
    fun `goes through the browser once more when the server wants to see a new sign-in`() =
        runTest {
            val app = waiting()
            app.server.staleSession = "session_1"

            app.flow.restoreAccount()
            assertEquals(WAITING, app.session.state.value)
            assertEquals(true, assertIs<Step.Open>(app.flow.step.value).address.endsWith("&fresh=1"))
            app.browse()

            assertIs<SignInState.SignedIn>(app.session.state.value)
            assertEquals(Step.Idle, app.flow.step.value)
            // The sign-in before it has no use any more.
            app.session.owedSent()
            assertEquals(listOf("session_1" to "current"), app.server.revoked)
        }

    @Test
    fun `closing that browser says nothing, and another try can follow`() =
        runTest {
            val app = waiting()
            app.server.staleSession = "session_1"
            app.flow.restoreAccount()
            app.flow.opened(true)
            app.flow.closed()
            assertEquals(Step.Idle, app.flow.step.value)

            app.flow.restoreAccount()
            assertIs<Step.Open>(app.flow.step.value)
        }

    @Test
    fun `someone else signing in there doesn't keep their account by accident`() =
        runTest {
            val app = waiting()
            app.server.staleSession = "session_1"
            app.flow.restoreAccount()
            app.server.deletion = LATER

            app.browse()

            assertEquals(WAITING.copy(at = Instant.parse(LATER)), app.session.state.value)
            assertEquals(Step.Idle, app.flow.step.value)
        }

    @Test
    fun `an answer that was lost doesn't stand in the way`() =
        runTest {
            val app = waiting()
            app.server.online = false
            app.flow.restoreAccount()
            assertEquals(WAITING, app.session.state.value)
            assertEquals(Step.Failed, app.flow.step.value)

            app.server.online = true
            app.server.deletion = null
            app.flow.restoreAccount()
            assertIs<SignInState.SignedIn>(app.session.state.value)
        }

    @Test
    fun `without its session only a new sign-in can go on`() =
        runTest {
            val app = waiting()
            app.phone.skipped += FakeServer.LIFETIME
            app.server.endEverySession()

            app.flow.restoreAccount()

            assertEquals(SignInState.SignedOut(), app.session.state.value)
            assertEquals(Step.Failed, app.flow.step.value)
            app.flow.forget()
            assertEquals(Step.Idle, app.flow.step.value)
        }

    @Test
    fun `an account that can't be kept any more isn't opened`() =
        runTest {
            val phone = Phone(this)
            phone.server.deletion = DAY
            for (answer in listOf(
                Answer(200, """{"deletion":null}"""),
                Answer(200, """{"deletion":{"id":"a","state":"purging","purgeAfter":"$DAY"}}"""),
                Answer(200, """{"deletion":{"id":"a","state":"scheduled","purgeAfter":"soon"}}"""),
                Answer(503),
            )) {
                phone.server.answer(FakeServer.DELETION, answer)
                val session = phone.launch()
                session.restore()
                assertFails(Reason.Binding) { phone.signIn(session) }
                assertEquals(SignInState.SignedOut(), session.state.value)
            }
            assertEquals(4, phone.server.revoked.size)
        }

    @Test
    fun `signing out leaves the account to its deletion`() =
        runTest {
            val app = waiting()

            assertEquals(SignOutResult.Revoked, app.session.signOut(SignOutScope.Current))

            assertEquals(SignInState.SignedOut(), app.session.state.value)
            assertEquals(listOf("session_1" to "current"), app.server.revoked)
            assertEquals(DAY, app.server.deletion)
            assertFails(Reason.SignedOut) { app.session.restoreAccount() }
        }

    @Test
    fun `an answer that comes after the sign-out doesn't keep the account`() =
        runTest {
            val app = waiting()
            app.server.staleSession = "session_1"
            app.flow.restoreAccount()
            val address = assertIs<Step.Open>(app.flow.step.value).address
            app.flow.opened(true)
            app.flow.closed()
            app.session.signOut(SignOutScope.Current)
            app.flow.forget()

            app.flow.answered(app.phone.callback(address))

            assertEquals(WAITING, app.session.state.value)
            assertEquals(DAY, app.server.deletion)
        }

    @Test
    fun `a sign-out without a connection is sent later`() =
        runTest {
            val app = waiting()
            app.server.online = false
            assertEquals(SignOutResult.Owed, app.session.signOut(SignOutScope.Current))
            app.server.online = true

            val next = app.phone.launch()
            next.restore()
            next.owedSent()

            assertEquals(listOf("session_1" to "current"), app.server.revoked)
            assertNull(app.phone.vault.record)
        }

    private companion object {
        const val DAY = "2026-12-26T10:00:00.000Z"
        const val LATER = "2026-12-28T10:00:00.000Z"
        val WAITING = SignInState.DeletionScheduled("fixture@example.invalid", Instant.parse(DAY))
    }
}
