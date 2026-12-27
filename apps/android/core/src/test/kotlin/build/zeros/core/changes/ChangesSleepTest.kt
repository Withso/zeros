package build.zeros.core.changes

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class ChangesSleepTest {
    @Test
    fun `the state of the workspace says how awake it is`() =
        runTest {
            val phone = asleep()
            val sleep = phone.sleep()

            fun state(
                state: WorkspaceState,
                isRecoverable: Boolean? = null,
            ): Wakefulness {
                phone.change { copy(state = ServerValue.Known(state), recoverable = isRecoverable) }
                return sleep.state.value
            }
            assertEquals(Wakefulness.Asleep, state(WorkspaceState.Stopped))
            assertEquals(Wakefulness.Asleep, state(WorkspaceState.Stopping))
            assertEquals(Wakefulness.Starting, state(WorkspaceState.Starting))
            assertEquals(Wakefulness.Starting, state(WorkspaceState.Creating))
            assertEquals(Wakefulness.Starting, state(WorkspaceState.Running))
            assertEquals(Wakefulness.Failed, state(WorkspaceState.Failed, isRecoverable = true))
            assertEquals(Wakefulness.Closed, state(WorkspaceState.Failed))
            assertEquals(Wakefulness.Closed, state(WorkspaceState.Deleted))
            phone.change { copy(state = ServerValue.Unknown("dreaming")) }
            assertEquals(Wakefulness.Closed, sleep.state.value)
            phone.link(LinkState.Open)
            assertEquals(Wakefulness.Awake, sleep.state.value)
            phone.change { copy(archivedAt = "2026-01-02T00:00:00.000Z") }
            assertEquals(Wakefulness.Closed, sleep.state.value)
        }

    @Test
    fun `a workspace that runs is awake before the link is open and after it broke`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.link(LinkState.Closed)
            val sleep = phone.sleep()
            val seen = phone.states(sleep)

            for (state in listOf(LinkState.Opening, LinkState.Open, LinkState.Opening, LinkState.Refused)) {
                phone.link(state)
            }

            assertEquals(listOf(Wakefulness.Awake), seen)
        }

    @Test
    fun `it starts once, and the link opens by itself when the workspace runs`() =
        runTest {
            val phone = asleep()
            val answer = CompletableDeferred<Unit>()
            phone.routes["start"] = {
                answer.await()
                phone.reply(WorkspaceState.Starting, STARTED)
            }
            val sleep = phone.sleep()
            val seen = phone.states(sleep)

            sleep.start()
            sleep.start()
            runCurrent()
            assertEquals(Wakefulness.Starting, sleep.state.value)
            assertEquals(listOf("start" to "{}"), phone.posted)

            answer.complete(Unit)
            runCurrent()
            assertEquals(Wakefulness.Starting, sleep.state.value, "the old news still says that it sleeps")
            phone.news(WorkspaceState.Starting, STARTED)
            phone.news(WorkspaceState.Running, RUNNING)
            assertEquals(Wakefulness.Starting, sleep.state.value, "its computer isn't ready yet")
            phone.link(LinkState.Opening)
            advanceTimeBy(1.minutes)
            phone.link(LinkState.Open)

            assertEquals(listOf(Wakefulness.Asleep, Wakefulness.Starting, Wakefulness.Awake), seen)
        }

    @Test
    fun `someone else can start it`() =
        runTest {
            val phone = asleep()
            val sleep = phone.sleep()
            val seen = phone.states(sleep)

            phone.news(WorkspaceState.Starting, STARTED)
            phone.news(WorkspaceState.Running, RUNNING)
            phone.link(LinkState.Opening)
            phone.link(LinkState.Open)
            phone.link(LinkState.Opening)

            assertEquals(listOf(Wakefulness.Asleep, Wakefulness.Starting, Wakefulness.Awake), seen)
            assertEquals(emptyList(), phone.posted)
        }

    @Test
    fun `the link can know first that it stopped`() =
        runTest {
            val phone = ChangesPhone(this)
            val sleep = phone.sleep()
            val seen = phone.states(sleep)

            phone.link(LinkState.Asleep)
            assertEquals(Wakefulness.Asleep, sleep.state.value)
            phone.news(WorkspaceState.Stopped, STARTED)
            phone.news(WorkspaceState.Running, RUNNING)
            phone.link(LinkState.Open)

            assertEquals(
                listOf(Wakefulness.Awake, Wakefulness.Asleep, Wakefulness.Starting, Wakefulness.Awake),
                seen,
            )
        }

    @Test
    fun `a start that is turned down can be tried again`() =
        runTest {
            val phone = asleep()
            phone.routes["start"] = { ChangesPhone.refused(409, "workspace_busy") }
            val sleep = phone.sleep()

            sleep.start()
            runCurrent()
            assertEquals(Wakefulness.Failed, sleep.state.value)
            phone.link(LinkState.Opening)
            phone.link(LinkState.Asleep)
            assertEquals(Wakefulness.Failed, sleep.state.value, "that the link tried again changes nothing")

            phone.routes["start"] = { phone.reply(WorkspaceState.Starting, STARTED) }
            sleep.start()
            runCurrent()
            assertEquals(Wakefulness.Starting, sleep.state.value)
        }

    @Test
    fun `a workspace that stops again didn't start`() =
        runTest {
            val phone = asleep()
            phone.routes["start"] = { phone.reply(WorkspaceState.Starting, STARTED) }
            val sleep = phone.sleep()
            sleep.start()
            runCurrent()

            phone.news(WorkspaceState.Starting, STARTED)
            assertEquals(Wakefulness.Starting, sleep.state.value)
            phone.news(WorkspaceState.Stopped, RUNNING)

            assertEquals(Wakefulness.Failed, sleep.state.value)
        }

    @Test
    fun `nobody waits for ever`() =
        runTest {
            val phone = asleep()
            phone.routes["start"] = { phone.reply(WorkspaceState.Starting, STARTED) }
            val sleep = phone.sleep()
            sleep.start()
            advanceTimeBy(119.seconds)
            assertEquals(Wakefulness.Starting, sleep.state.value)
            advanceTimeBy(2.seconds)
            assertEquals(Wakefulness.Failed, sleep.state.value, "no news came at all")

            phone.link(LinkState.Opening)
            phone.news(WorkspaceState.Running, RUNNING)
            advanceTimeBy(119.seconds)
            assertEquals(Wakefulness.Starting, sleep.state.value)
            advanceTimeBy(2.seconds)
            assertEquals(Wakefulness.Awake, sleep.state.value, "what is asked now says what is wrong")
        }

    @Test
    fun `it is awake without a link that nobody keeps open`() =
        runTest {
            val phone = asleep()
            phone.link(LinkState.Closed)
            phone.routes["start"] = { phone.reply(WorkspaceState.Starting, STARTED) }
            val sleep = phone.sleep()
            sleep.start()
            runCurrent()

            phone.news(WorkspaceState.Running, RUNNING)

            assertEquals(Wakefulness.Awake, sleep.state.value)
        }

    @Test
    fun `a broken workspace is repaired instead`() =
        runTest {
            val phone = asleep()
            phone.change { copy(state = ServerValue.Known(WorkspaceState.Failed), recoverable = true) }
            phone.routes["recover"] = { phone.reply(WorkspaceState.Starting, STARTED) }
            val sleep = phone.sleep()

            sleep.start()
            runCurrent()

            assertEquals("recover", phone.posted.single().first)
            assertEquals(Wakefulness.Starting, sleep.state.value)
        }

    @Test
    fun `a workspace that a start brings back can be started`() =
        runTest {
            for (code in listOf("checkpoint_download_failed", "execution_first_boot_failed")) {
                val phone = asleep()
                phone.change { copy(state = ServerValue.Known(WorkspaceState.Failed), errorCode = code) }
                phone.routes["start"] = { phone.reply(WorkspaceState.Starting, STARTED) }
                val sleep = phone.sleep()
                assertEquals(Wakefulness.Failed, sleep.state.value, code)

                sleep.start()
                runCurrent()

                assertEquals("start", phone.posted.single().first)
                assertEquals(Wakefulness.Starting, sleep.state.value)
            }
        }

    @Test
    fun `who may only look can't start it`() =
        runTest {
            val phone = asleep()
            val sleep = phone.sleep(viewer = "someone else")

            sleep.start()
            runCurrent()

            assertEquals(Wakefulness.Closed, sleep.state.value)
            assertEquals(emptyList(), phone.posted)
        }

    private fun TestScope.asleep() =
        ChangesPhone(this).apply {
            link.value = LinkState.Asleep
            change { copy(state = ServerValue.Known(WorkspaceState.Stopped)) }
        }

    private fun ChangesPhone.link(state: LinkState) {
        link.value = state
        test.runCurrent()
    }

    private fun ChangesPhone.news(
        state: WorkspaceState,
        at: String,
    ) = change { copy(state = ServerValue.Known(state), updatedAt = at) }

    /** Everything that the person saw, one after the other. */
    private fun ChangesPhone.states(sleep: WorkspaceSleep): List<Wakefulness> {
        val seen = mutableListOf<Wakefulness>()
        sleep.state.onEach { seen += it }.launchIn(scope)
        return seen
    }

    private fun ChangesPhone.reply(
        state: WorkspaceState,
        at: String,
    ): String {
        val changed: Workspace = workspace.value.copy(state = ServerValue.Known(state), updatedAt = at)
        return WireJson.encodeToString(WorkspaceResponse(changed))
    }

    private companion object {
        const val STARTED = "2036-01-01T00:00:05.000Z"
        const val RUNNING = "2036-01-01T00:00:09.000Z"
    }
}
