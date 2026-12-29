package build.zeros.core.home

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceConnection
import build.zeros.core.live.LiveNotice
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.time.Duration.Companion.minutes

/** The live connections of an organization's workspaces, and what ends them. */
@OptIn(ExperimentalCoroutinesApi::class)
class OpenLinksTest {
    private fun home(test: suspend TestScope.(HomePhone) -> Unit) =
        runTest {
            val phone = HomePhone(this)
            phone.workspaces += listOf(workspace("a"), workspace("b"))
            phone.start()
            test(phone)
        }

    private fun TestScope.show(phone: HomePhone): WorkspaceConnection {
        val link = phone.home.links.open(id("a"))
        backgroundScope.launch { link.stayOpen() }
        runCurrent()
        return link
    }

    @Test
    fun `a workspace has one link, whatever the case of its ID`() =
        home { phone ->
            val links = phone.home.links
            assertSame(links.open(id("a")), links.open(id("a").uppercase()))
            assertNotSame(links.open(id("a")), links.open(id("b")))
            assertEquals(emptyList(), phone.machine.asked)
        }

    @Test
    fun `the end of the access closes the link for good`() =
        home { phone ->
            val link = show(phone)
            phone.machine.ready()
            runCurrent()
            assertEquals(LinkState.Open, link.state.value)

            phone.home.notice(LiveNotice.WorkspaceRemoved(id("a").uppercase()))
            runCurrent()
            assertEquals(LinkState.Refused, link.state.value)
            assertFalse(phone.machine.socket.isOpen)
            assertEquals(404, assertFailsWith<CloudFailure> { link.ask("ASK") }.status)
            backgroundScope.launch { link.stayOpen() }
            advanceTimeBy(20.minutes)
            assertEquals(LinkState.Refused, link.state.value)
            assertEquals(1, phone.machine.asked.size)
            assertNotSame(link, phone.home.links.open(id("a")))
        }

    @Test
    fun `a phone that has a connection again doesn't wait`() =
        home { phone ->
            phone.machine.refusal = 503 to "unavailable"
            show(phone)
            advanceTimeBy(20.minutes)
            val before = phone.machine.asked.size
            phone.home.catchUp()
            runCurrent()
            assertEquals(before + 1, phone.machine.asked.size)
        }

    @Test
    fun `a workspace that starts to run is reached at once`() =
        home { phone ->
            fun change(state: WorkspaceState) {
                phone.workspaces.replaceAll {
                    if (it.id == id("a")) it.copy(state = ServerValue.Known(state)) else it
                }
                phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION, id("a")))
                runCurrent()
            }
            change(WorkspaceState.Stopped)
            phone.machine.refusal = 409 to "cloud_workspace_not_running"
            val link = show(phone)
            assertEquals(LinkState.Asleep, link.state.value)
            val before = phone.machine.asked.size
            change(WorkspaceState.Starting)
            assertEquals(before, phone.machine.asked.size)

            phone.machine.refusal = null
            change(WorkspaceState.Running)
            phone.machine.ready()
            runCurrent()
            assertEquals(LinkState.Open, link.state.value)
            assertEquals(before + 1, phone.machine.asked.size)
        }

    @Test
    fun `leaving the organization or the account closes every link`() =
        home { phone ->
            val link = show(phone)
            phone.machine.ready()
            runCurrent()
            phone.start()
            assertEquals(LinkState.Closed, link.state.value)
            assertFalse(phone.machine.socket.isOpen)
        }
}
