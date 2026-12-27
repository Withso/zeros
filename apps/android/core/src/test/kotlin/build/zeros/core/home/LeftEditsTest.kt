package build.zeros.core.home

import build.zeros.core.FakeSavedReads
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Organization
import build.zeros.core.OrganizationWorkspaceCapabilities
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.auth.AuthConfig
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.Channel
import build.zeros.core.auth.FakeServer
import build.zeros.core.auth.Phone
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.live.FakeStreams
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.addSix
import build.zeros.core.rooms.RoomServer
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.core.send.FakeSavedSends
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What becomes of a changed session when the person goes to another organization. */
@OptIn(ExperimentalCoroutinesApi::class)
class LeftEditsTest {
    private val server = RoomServer().apply { addSix() }

    private fun account(test: suspend TestScope.(AccountHome) -> Unit) =
        runTest {
            val phone = Phone(this)
            phone.server.organizations = listOf(organization(MINE), organization(OTHER))
            phone.signedIn()
            val session =
                AuthSession(
                    config = AuthConfig(Channel.Alpha, "1.2.3", FakeServer.CLIENT),
                    transport = { answer(phone, it) },
                    vault = phone.vault,
                    accounts = phone.accounts,
                    scope = backgroundScope,
                    io = StandardTestDispatcher(testScheduler),
                    clock = Clock.fixed(Instant.ofEpochSecond(Phone.START), ZoneOffset.UTC),
                )
            session.restore()
            val home =
                AccountHome(
                    account = phone.account,
                    api = "https://api-alpha.zeros.build",
                    session = session,
                    streams = FakeStreams(),
                    accountPictures = { null },
                    saved = FakeSavedReads(),
                    savedChats = FakeSavedChats(),
                    savedSends = FakeSavedSends(),
                    sends = true,
                    isOnline = flowOf(true),
                    scope = backgroundScope,
                )
            runCurrent()
            test(home)
        }

    private suspend fun answer(
        phone: Phone,
        request: HttpRequest,
    ): HttpResponse {
        val path = request.url.substringAfter("://").substringAfter('/')
        if (path.startsWith("${FakeServer.LIST}/${id("a")}/")) return server.send(request)
        val isMine = path.startsWith("${FakeServer.LIST}?") && MINE in path && "archived=only" !in path
        if (!isMine) return phone.server.send(request)
        val mine =
            workspace("a").copy(
                creatorUserId = phone.account.accountId,
                chatEdits = 1,
                readOnly = null,
                canExecute = null,
                canManage = null,
            )
        val list = WorkspaceListResponse(listOf(mine), teamSharing = 1, nextCursor = null)
        return HttpResponse(200, emptyMap(), WireJson.encodeToString(list).encodeToByteArray())
    }

    private fun organization(id: String) =
        Organization(
            id = id,
            name = id,
            logo = null,
            role = "member",
            isPersonal = false,
            workspaceCapabilities = OrganizationWorkspaceCapabilities(local = true, cloud = true),
            seat = "pro",
        )

    private fun AccountHome.inside(): OrganizationHome = assertIs<AccountPlace.Inside>(place.value).home

    private fun TestScope.show(account: AccountHome): WorkspaceRooms {
        val rooms = account.inside().rooms.open(id("a"))
        rooms.appear()
        runCurrent()
        return rooms
    }

    private fun TestScope.enter(
        account: AccountHome,
        organizationId: String,
    ) {
        account.enter(organizationId)
        runCurrent()
        assertEquals(organizationId, account.inside().organizationId)
    }

    /** The agent works, and the person agrees to end that. */
    private fun TestScope.stopAndClose(account: AccountHome) {
        val rooms = show(account)
        server.chat("rows").isBusy = true
        account.inside().heard(mapOf(id("a") to mapOf("rows" to LiveState.Working)))
        runCurrent()
        rooms.close("rows")
        rooms.answer(closes = true)
        runCurrent()
        assertFalse(server.chat("rows").isBusy)
        assertFalse(server.chat("rows").isClosed)
    }

    @Test
    fun `a session whose agent was stopped is closed too`() =
        account { account ->
            stopAndClose(account)
            enter(account, OTHER)
            advanceTimeBy(5.seconds)
            assertTrue(server.chat("rows").isClosed)
        }

    @Test
    fun `who comes back meanwhile finds it closed`() =
        account { account ->
            stopAndClose(account)
            enter(account, OTHER)
            enter(account, MINE)
            val rooms = show(account)
            assertFalse(server.chat("rows").isClosed)
            assertEquals(
                true,
                rooms.state.value
                    .room("rows")
                    ?.isClosed,
            )
            advanceTimeBy(1.minutes)
            assertTrue(server.chat("rows").isClosed)
        }

    @Test
    fun `a name that waits for the one before it arrives`() =
        account { account ->
            val rooms = show(account)
            val first = CompletableDeferred<Unit>()
            server.holds["edit"] = first
            rooms.rename("note", "First")
            rooms.rename("note", "Second")
            runCurrent()
            enter(account, OTHER)
            first.complete(Unit)
            runCurrent()
            assertEquals("Second", server.chat("note").title)
        }

    @Test
    fun `what the person does after coming back counts more than what still waited`() =
        account { account ->
            val rooms = show(account)
            rooms.close("rows")
            runCurrent()
            server.isOnline = false
            rooms.undo()
            advanceTimeBy(10.seconds)
            enter(account, OTHER)
            enter(account, MINE)
            val again = show(account)
            server.isOnline = true
            again.close("rows")
            advanceTimeBy(3.minutes)
            assertTrue(server.chat("rows").isClosed)
            assertEquals(
                true,
                again.state.value
                    .room("rows")
                    ?.isClosed,
            )
        }

    private companion object {
        const val MINE = HomePhone.ORGANIZATION
        const val OTHER = "33333333-3333-4333-8333-333333333333"
    }
}
