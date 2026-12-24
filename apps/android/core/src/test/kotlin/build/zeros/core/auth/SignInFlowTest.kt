package build.zeros.core.auth

import build.zeros.core.auth.FakeServer.Answer
import build.zeros.core.auth.SignInFlow.Step
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

@OptIn(ExperimentalCoroutinesApi::class)
class SignInFlowTest {
    private class App(
        test: TestScope,
        val phone: Phone = Phone(test),
    ) {
        val session = phone.launch()
        val flow = SignInFlow(session)
        val opened = mutableListOf<String>()

        suspend fun start() {
            flow.start()
            opened += (flow.step.value as? Step.Open ?: return).address
            flow.opened(true)
        }

        fun callback(answer: String = "code=one-time") = phone.callback(opened.last(), answer)
    }

    private suspend fun TestScope.app(phone: Phone = Phone(this)): App = App(this, phone).also { it.session.restore() }

    @Test
    fun `goes through the browser and back into the account`() =
        runTest {
            val app = app()
            app.start()
            assertEquals(Step.Browser, app.flow.step.value)

            val answer = CompletableDeferred<Unit>()
            app.phone.server.held[FakeServer.ME] = answer
            launch { app.flow.answered(app.callback()) }
            runCurrent()
            assertEquals(Step.Finishing, app.flow.step.value)
            // The app comes to the front after the answer, which isn't someone closing the browser.
            app.flow.closed()
            app.start()
            assertEquals(1, app.opened.size)

            answer.complete(Unit)
            runCurrent()
            assertEquals(Step.Idle, app.flow.step.value)
            assertIs<SignInState.SignedIn>(app.session.state.value)
        }

    @Test
    fun `closing the browser says nothing, and its answer still counts afterwards`() =
        runTest {
            val app = app()
            app.start()
            app.flow.closed()
            assertEquals(Step.Idle, app.flow.step.value)

            app.flow.answered(app.callback())
            assertIs<SignInState.SignedIn>(app.session.state.value)
        }

    @Test
    fun `says that it failed until the next try`() =
        runTest {
            val app = app()
            app.flow.start()
            app.flow.opened(false)
            assertEquals(Step.Failed, app.flow.step.value)

            app.start()
            app.flow.failed()
            assertEquals(Step.Failed, app.flow.step.value)

            app.start()
            app.flow.answered(app.callback("error=access_denied"))
            assertEquals(Step.Failed, app.flow.step.value)
            app.phone.vault.broken = true
            app.start()
            assertEquals(Step.Failed, app.flow.step.value)
            app.phone.vault.broken = false
            app.start()
            assertEquals(Step.Browser, app.flow.step.value)
        }

    @Test
    fun `a version that is too old closes the app, but its sign-in went through`() =
        runTest {
            val app = app()
            app.phone.server.answer(FakeServer.ME, Answer(426))
            app.start()
            app.flow.answered(app.callback())
            assertIs<SignInState.Closed>(app.session.state.value)
            assertEquals(Step.Idle, app.flow.step.value)
        }

    @Test
    fun `an address nobody waits for says nothing`() =
        runTest {
            val app = app()
            app.flow.answered(Phone.CALLBACK)
            app.flow.opened(true)
            assertEquals(Step.Idle, app.flow.step.value)

            app.flow.start()
            val open = app.flow.step.value
            assertIs<Step.Open>(open)
            app.flow.answered(Phone.CALLBACK)
            assertEquals(open, app.flow.step.value)
        }

    @Test
    fun `says that the browser failed even if the app was closed behind it`() =
        runTest {
            val app = app()
            app.start()
            val later = App(this, app.phone)
            later.session.restore()
            later.flow.failed()
            assertEquals(Step.Failed, later.flow.step.value)
        }

    @Test
    fun `an answer that starts the app again waits for the launch`() =
        runTest {
            val app = app()
            app.start()
            val callback = app.callback()

            val later = App(this, app.phone)
            launch { later.flow.answered(callback) }
            runCurrent()
            assertEquals(SignInState.Starting, later.session.state.value)
            later.session.restore()
            runCurrent()
            assertIs<SignInState.SignedIn>(later.session.state.value)
        }
}
