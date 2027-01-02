package build.zeros.core.home

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class OrganizationHomeTest {
    private fun home(test: suspend TestScope.(HomePhone) -> Unit) = runTest { test(HomePhone(this)) }

    private val HomePhone.state get() = home.state.value
    private val HomePhone.names get() = state.rows.map { it.name }

    private fun HomePhone.row(name: String) = state.rows.first { it.name == name }

    private fun TestScope.change(
        phone: HomePhone,
        change: (HomeView) -> HomeView,
    ) {
        phone.home.change(change)
        runCurrent()
    }

    /** What the live connection says: for each workspace the state of its session, or null for an idle one. */
    private fun TestScope.hear(
        phone: HomePhone,
        vararg states: Pair<String, LiveState?>,
    ) {
        phone.home.heard(
            states.associate { (name, state) -> id(name) to listOfNotNull(state).associateBy { "chat" } },
        )
        runCurrent()
    }

    private fun Workspace.at(state: WorkspaceState) = copy(state = ServerValue.Known(state))

    @Test
    fun `Home opens with the active workspaces, the latest first`() =
        home { phone ->
            phone.workspaces +=
                listOf(workspace("a", hour = 1), workspace("b", hour = 3), workspace("c", isArchived = true))
            phone.start()
            assertEquals(HomeContent.Rows, phone.state.content)
            assertEquals(listOf("b", "a"), phone.names)
            assertEquals(Instant.parse("2026-01-02T03:00:00Z"), phone.row("b").updatedAt)
            assertEquals(listOf("active"), phone.asked, "archived ones are read only when they are shown")
        }

    @Test
    fun `nothing is never said before it is known`() =
        home { phone ->
            phone.isOnline = false
            phone.start()
            assertEquals(HomeContent.Unavailable, phone.state.content)
            assertTrue(phone.state.isMissed)
            assertFalse(phone.home.refresh())

            phone.isOnline = true
            phone.home.catchUp()
            runCurrent()
            assertEquals(HomeContent.Empty, phone.state.content)
            assertFalse(phone.state.isMissed)
            assertTrue(phone.home.refresh())
        }

    @Test
    fun `a later start without a network shows the last list and says that it is old`() =
        home { phone ->
            phone.workspaces += workspace("a")
            phone.start()
            phone.isOnline = false
            phone.start()
            assertEquals(HomeContent.Rows, phone.state.content)
            assertEquals(listOf("a"), phone.names)
            assertTrue(phone.state.isMissed)
        }

    @Test
    fun `a later start shows the last list until the server answers, and everyone else waits for the answer`() =
        home { phone ->
            phone.workspaces +=
                listOf(workspace("a", hour = 2), workspace("b", hour = 1)).map { it.at(WorkspaceState.Running) }
            phone.start()
            hear(phone, "a" to LiveState.Working)

            phone.answer = CompletableDeferred()
            phone.start()
            assertEquals(HomeContent.Loading, phone.state.content)
            assertEquals(emptyList(), phone.names)
            val earlier = assertNotNull(phone.state.earlier)
            assertEquals(HomeContent.Rows, earlier.content)
            assertEquals(listOf("a", "b"), earlier.rows.map { it.name })
            assertEquals(listOf(RowState.Idle, RowState.Idle), earlier.rows.map { it.state }, "only the server knows")
            assertFalse(earlier.isMissed)
            assertNull(phone.home.currentWorkspace(id("a")))

            phone.workspaces[1] = workspace("b", hour = 3)
            phone.answer.complete(Unit)
            runCurrent()
            assertNull(phone.state.earlier)
            assertEquals(listOf("b", "a"), phone.names)
        }

    @Test
    fun `archived workspaces of the last list stay until the new ones are there`() =
        home { phone ->
            phone.workspaces += listOf(workspace("a", hour = 1), workspace("old", hour = 2, isArchived = true))
            phone.start()
            change(phone) { it.copy(showsArchived = true) }

            phone.archivedAnswer = CompletableDeferred()
            phone.start()
            assertEquals(listOf("a"), phone.names)
            assertEquals(
                listOf("old", "a"),
                phone.state.shown.rows
                    .map { it.name },
            )
            phone.archivedAnswer.complete(Unit)
            runCurrent()
            assertEquals(listOf("old", "a"), phone.names)
            assertNull(phone.state.earlier)
        }

    @Test
    fun `an old list without a workspace never says that there is none`() =
        home { phone ->
            phone.start()
            assertEquals(HomeContent.Empty, phone.state.content)
            phone.answer = CompletableDeferred()
            phone.start()
            assertEquals(HomeContent.Loading, phone.state.shown.content)
            phone.workspaces += workspace("a")
            phone.answer.complete(Unit)
            runCurrent()
            assertEquals(listOf("a"), phone.names)
        }

    @Test
    fun `archived workspaces are read once they are shown`() =
        home { phone ->
            phone.workspaces += listOf(workspace("a", hour = 1), workspace("old", hour = 2, isArchived = true))
            phone.start()
            change(phone) { it.copy(showsArchived = true) }
            assertEquals(listOf("old", "a"), phone.names)
            assertEquals(RowState.Archived, phone.row("old").state)
            change(phone) { it.copy(showsArchived = false) }
            assertEquals(listOf("a"), phone.names)

            // The choice is there after a restart, before anything is read.
            change(phone) { it.copy(showsArchived = true) }
            phone.start()
            assertEquals(listOf("old", "a"), phone.names)
        }

    @Test
    fun `a workspace that is archived while it is open is still known, and one that is removed isn't`() =
        home { phone ->
            phone.workspaces += workspace("a")
            phone.start()
            phone.workspaces[0] = workspace("a", isArchived = true)
            phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION, id("a")))
            runCurrent()
            assertEquals(emptyList(), phone.names)
            assertNotNull(
                phone.home
                    .workspace(id("a"))
                    .first()
                    ?.archivedAt,
            )

            phone.home.notice(LiveNotice.WorkspaceRemoved(id("a")))
            runCurrent()
            assertNull(phone.home.workspace(id("a")).first())
        }

    @Test
    fun `the open workspace is read alone when the list leaves it out`() =
        home { phone ->
            phone.workspaces += listOf(workspace("a"), workspace("b"))
            phone.start()
            phone.home.show(id("a"))
            phone.workspaces[0] = workspace("a", isArchived = true)
            phone.workspaces[1] = workspace("b", isArchived = true)
            phone.home.refresh()
            runCurrent()
            assertNotNull(
                phone.home
                    .workspace(id("a"))
                    .first()
                    ?.archivedAt,
            )
        }

    @Test
    fun `without an active workspace the archived ones decide what Home says`() =
        home { phone ->
            phone.workspaces += listOf(workspace("a"), workspace("old", isArchived = true))
            phone.start()
            assertEquals(listOf("active"), phone.asked)
            phone.workspaces.removeAll { it.name == "a" }
            assertTrue(phone.home.refresh())
            runCurrent()
            assertEquals(HomeContent.OnlyArchived, phone.state.content)
            assertEquals(emptyList(), phone.names)
            change(phone) { it.copy(showsArchived = true) }
            assertEquals(HomeContent.Rows, phone.state.content)
            assertEquals(listOf("old"), phone.names)
        }

    @Test
    fun `a change made before the saved menu was read joins it`() =
        home { phone ->
            phone.start()
            change(phone) { it.copy(isCompact = true) }
            val home = phone.start()
            phone.home.change { it.copy(sort = HomeSort.Name) }
            runCurrent()
            assertEquals(HomeView(sort = HomeSort.Name, isCompact = true), home.state.value.view)
        }

    @Test
    fun `whose work it is decides what Home shows`() =
        home { phone ->
            fun theirs(
                name: String,
                following: Boolean,
                pinned: Boolean = false,
            ) = workspace(name).copy(creatorUserId = "someone", following = following, pinned = pinned)
            phone.workspaces +=
                listOf(
                    workspace("a").copy(following = false),
                    theirs("b", true),
                    theirs("c", false, true),
                    theirs("d", false),
                )
            phone.start()
            assertTrue(phone.state.sharesTeam)
            assertEquals(
                listOf(WorkspaceOwner.Mine, WorkspaceOwner.Following, WorkspaceOwner.Following, null),
                phone.state.rows.map { it.owner },
            )
            phone.workspaces.removeAll { it.name != "d" }
            assertTrue(phone.home.refresh())
            runCurrent()
            assertEquals(HomeContent.Empty, phone.state.content, "only Search shows the last one")
        }

    @Test
    fun `the menu keeps a choice by owner that means nothing here`() =
        home { phone ->
            phone.workspaces += workspace("a")
            phone.start()
            change(phone) { it.groupedBy(HomeGrouping.Owner).copy(isCompact = true) }
            assertEquals(HomeView(isCompact = true), phone.state.view)
            phone.workspaces[0] = workspace("a").copy(following = true)
            phone.home.refresh()
            runCurrent()
            assertEquals(HomeGrouping.Owner, phone.state.view.grouping)
        }

    @Test
    fun `a finish that nobody saw is unread until the workspace opens`() =
        home { phone ->
            phone.workspaces += listOf(workspace("a"), workspace("b"))
            phone.start()
            hear(phone, "a" to LiveState.Working, "b" to LiveState.Waiting)
            assertEquals(RowState.Working, phone.row("a").state)
            assertEquals(RowState.NeedsInput, phone.row("b").state)
            hear(phone, "a" to null, "b" to LiveState.Waiting)
            assertEquals(RowState.Done, phone.row("a").state)
            assertEquals(AgentStatus.NeedsYou, phone.row("a").status)

            phone.start()
            assertTrue(phone.row("a").isUnread, "also after a restart")
            phone.home.show(id("a").uppercase())
            runCurrent()
            assertFalse(phone.row("a").isUnread)
            assertEquals(listOf(id("a")), phone.state.view.opened)
            phone.start()
            assertFalse(phone.row("a").isUnread)
        }

    @Test
    fun `while nothing is heard an agent stays at work, until its machine is read as stopped`() =
        home { phone ->
            phone.workspaces +=
                listOf(workspace("a").at(WorkspaceState.Running), workspace("b").at(WorkspaceState.Stopped))
            phone.start()
            hear(phone, "a" to LiveState.Working, "b" to LiveState.Working)
            hear(phone)
            assertEquals(listOf(RowState.Working, RowState.Working), phone.state.rows.map { it.state })

            phone.workspaces[0] = workspace("a").at(WorkspaceState.Stopped)
            phone.home.refresh()
            runCurrent()
            assertEquals(listOf(RowState.Asleep, RowState.Asleep), phone.state.rows.map { it.state })

            hear(phone, "b" to LiveState.Working)
            assertEquals(RowState.Working, phone.row("b").state, "the live connection knows it better")
        }

    @Test
    fun `turns of another organization's workspaces change nothing`() =
        home { phone ->
            phone.workspaces += workspace("a")
            phone.start()
            hear(phone, "b" to LiveState.Working)
            hear(phone, "b" to null)
            phone.workspaces += workspace("b")
            phone.home.refresh()
            runCurrent()
            assertFalse(phone.row("b").isUnread)
        }

    @Test
    fun `the server's news are read at once`() =
        home { phone ->
            phone.workspaces += workspace("a")
            phone.start()
            phone.workspaces += workspace("b", hour = 1)
            phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION.uppercase(), id("b")))
            runCurrent()
            assertEquals(listOf("b", "a"), phone.names)

            hear(phone, "b" to LiveState.Working)
            hear(phone, "b" to null)
            phone.home.notice(LiveNotice.WorkspaceRemoved(id("b")))
            runCurrent()
            assertEquals(listOf("a"), phone.names)

            phone.workspaces.clear()
            phone.home.notice(LiveNotice.WorkspaceChanged("another", id("a")))
            runCurrent()
            assertEquals(listOf("a"), phone.names)
            phone.home.notice(LiveNotice.Everything)
            runCurrent()
            assertEquals(HomeContent.Empty, phone.state.content)
        }

    @Test
    fun `a machine that is started shows so in the list`() =
        home { phone ->
            phone.workspaces +=
                listOf(
                    workspace("a").at(WorkspaceState.Stopped),
                    workspace("b").at(WorkspaceState.Failed).copy(recoverable = true),
                )
            phone.start()
            phone.asked.clear()
            phone.home.start(id("a").uppercase())
            runCurrent()
            assertEquals(listOf("start", id("a")), phone.asked)
            assertEquals(ServerValue.Known(WorkspaceState.Starting), phone.row("a").workspace.state)
            assertEquals(ServerValue.Known(WorkspaceState.Failed), phone.row("b").workspace.state)

            phone.asked.clear()
            phone.home.start(id("b"))
            runCurrent()
            assertEquals(listOf("recover", id("b")), phone.asked)
            assertEquals(ServerValue.Known(WorkspaceState.Starting), phone.row("b").workspace.state)
        }

    @Test
    fun `an earlier request from the field cannot start an archived workspace`() =
        home { phone ->
            phone.workspaces += workspace("a").at(WorkspaceState.Stopped)
            phone.start()
            phone.workspaces[0] = workspace("a", isArchived = true).at(WorkspaceState.Stopped)
            phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION, id("a")))
            runCurrent()
            assertNotNull(
                phone.home
                    .workspace(id("a"))
                    .first()
                    ?.archivedAt,
            )
            phone.asked.clear()
            phone.home.start(id("a"))
            runCurrent()
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `a workspace that no list has isn't started`() =
        home { phone ->
            phone.workspaces += workspace("a").at(WorkspaceState.Stopped)
            phone.start()
            phone.asked.clear()
            phone.home.start(id("b"))
            runCurrent()
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `a machine that couldn't be started stays as it was, and says why`() =
        home { phone ->
            phone.workspaces += workspace("a").at(WorkspaceState.Stopped)
            phone.start()
            phone.asked.clear()
            phone.refusal = 409
            assertEquals(409, assertFailsWith<CloudFailure> { phone.home.start(id("a")) }.status)
            phone.isOnline = false
            val failure = assertFailsWith<CloudFailure> { phone.home.start(id("a")) }
            assertEquals(CloudFailure.Reason.Unreachable, failure.reason)
            runCurrent()
            assertEquals(listOf("start"), phone.asked)
            assertEquals(ServerValue.Known(WorkspaceState.Stopped), phone.row("a").workspace.state)
        }

    @Test
    fun `the open workspace is followed first`() =
        home { phone ->
            phone.workspaces +=
                listOf(workspace("a", hour = 1), workspace("b", hour = 2), workspace("c", isArchived = true))
            phone.start()
            assertEquals(listOf(id("b"), id("a")), phone.home.followed.first())
            phone.home.show(id("a"))
            runCurrent()
            assertEquals(listOf(id("a"), id("b")), phone.home.followed.first())

            // It was only read, and the screen before it goes when the new one is there already.
            phone.home.read(id("b"))
            phone.home.leave(id("b"))
            runCurrent()
            assertEquals(listOf(id("a"), id("b")), phone.home.followed.first())
            phone.home.leave(id("a").uppercase())
            runCurrent()
            assertEquals(listOf(id("b"), id("a")), phone.home.followed.first())
        }
}
