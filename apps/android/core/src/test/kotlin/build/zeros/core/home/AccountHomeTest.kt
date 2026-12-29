package build.zeros.core.home

import build.zeros.core.FakeSavedReads
import build.zeros.core.Organization
import build.zeros.core.OrganizationWorkspaceCapabilities
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.FakeServer
import build.zeros.core.auth.Phone
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.live.FakeStreams
import build.zeros.core.send.FakeSavedSends
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class AccountHomeTest {
    private class App(
        private val test: TestScope,
        private val phone: Phone,
        private val session: AuthSession,
    ) {
        val saved = FakeSavedReads()
        val streams = FakeStreams()
        val isOnline = MutableStateFlow(true)
        val server get() = phone.server
        private var scope = test.backgroundScope + SupervisorJob()
        lateinit var home: AccountHome
        val place get() = home.place.value

        fun start() {
            scope.cancel()
            scope = test.backgroundScope + SupervisorJob()
            home =
                AccountHome(
                    account = phone.account,
                    api = API,
                    session = session,
                    streams = streams,
                    accountPictures = { null },
                    saved = saved,
                    savedChats = FakeSavedChats(),
                    savedSends = FakeSavedSends(),
                    sends = true,
                    isOnline = isOnline,
                    scope = scope,
                )
            test.runCurrent()
        }

        /** The server names these organizations from now on. */
        suspend fun name(vararg names: String) {
            server.organizations = names.map(::organization)
            session.refresh()
            test.runCurrent()
        }
    }

    private fun app(
        vararg organizations: String,
        test: suspend TestScope.(App) -> Unit,
    ) = runTest {
        val phone = Phone(this)
        phone.server.organizations = organizations.map(::organization)
        val app = App(this, phone, phone.signedIn())
        app.start()
        test(app)
    }

    private val AccountPlace.name get() = assertIs<AccountPlace.Inside>(this).organization.name

    private val App.accountReads get() = server.requests.count { it.startsWith(FakeServer.ME) }

    private val App.reads get() = server.requests.filter { it.startsWith(FakeServer.LIST) }

    @Test
    fun deliveryNeverSelectsAnotherOrganizationOrOpensTwoSenders() =
        app("One", "Two") { app ->
            app.home.deliver("Two") { other ->
                assertEquals("One", app.place.name)
                app.home.enter("Two")
                runCurrent()
                assertSame(other, assertIs<AccountPlace.Inside>(app.place).home)
            }
            app.home.deliver("One") { assertEquals("Two", app.place.name) }
            app.home.deliver("Unknown") { error("Not a member") }
            app.start()
            assertEquals("Two", app.place.name)
        }

    @Test
    fun `the app opens in the organization it was left in`() =
        app("One", "Two") { app ->
            assertEquals("One", app.place.name)
            app.home.enter("Two")
            runCurrent()
            assertEquals("Two", app.place.name)
            assertTrue("organizationId=Two" in app.reads.last())
            app.start()
            assertEquals("Two", app.place.name)

            app.home.enter("Unknown")
            runCurrent()
            assertEquals("Two", app.place.name)
        }

    @Test
    fun `the open organization stays the same Home when only its name changes`() =
        app("One") { app ->
            val before = assertIs<AccountPlace.Inside>(app.place)
            app.server.organizations = listOf(organization("One").copy(name = "First"))
            assertTrue(app.home.checkAgain())
            runCurrent()
            val after = assertIs<AccountPlace.Inside>(app.place)
            assertEquals("First", after.organization.name)
            assertEquals(before.home, after.home)
        }

    @Test
    fun `an organization whose access ended is named until the person picks the next one`() =
        app("One", "Two") { app ->
            app.name("Two")
            assertEquals(AccountPlace.AccessEnded("One"), app.place)
            app.name("Two", "Three")
            assertEquals(AccountPlace.AccessEnded("One"), app.place)
            app.home.enter("Two")
            runCurrent()
            assertEquals("Two", app.place.name)
        }

    @Test
    fun `a list refused as if the organization didn't exist asks who the account is`() =
        app("One") { app ->
            app.server.organizations = emptyList()
            app.server.refusedLists = 404
            val home = assertIs<AccountPlace.Inside>(app.place).home
            assertFalse(home.refresh())
            runCurrent()
            assertEquals(AccountPlace.AccessEnded("One"), app.place)
        }

    @Test
    fun `a new account waits for its first organization`() =
        app { app ->
            assertEquals(AccountPlace.NoOrganization, app.place)
            app.server.online = false
            assertFalse(app.home.checkAgain())
            app.server.online = true
            assertTrue(app.home.checkAgain())
            assertEquals(AccountPlace.NoOrganization, app.place)
            app.name("One")
            assertEquals("One", app.place.name)
        }

    @Test
    fun `refresh reads the list, and the account while something there can change`() =
        app("One") { app ->
            val seated = app.reads.size to app.accountReads
            assertTrue(app.home.refresh())
            runCurrent()
            assertTrue(app.reads.size > seated.first)
            assertEquals(seated.second, app.accountReads)

            for (waiting in listOf(
                organization("One").copy(seat = "free"),
                organization("One").copy(workspaceCapabilities = OrganizationWorkspaceCapabilities(true, false)),
            )) {
                app.server.organizations = listOf(waiting)
                assertTrue(app.home.checkAgain())
                app.server.organizations = listOf(organization("One"))
                assertTrue(app.home.refresh())
                runCurrent()
                assertEquals(organization("One"), assertIs<AccountPlace.Inside>(app.place).organization)
            }
            app.server.online = false
            assertFalse(app.home.refresh())
        }

    @Test
    fun `an open session hears that cloud workspaces were turned off`() =
        app("One") { app ->
            val desk = assertIs<AccountPlace.Inside>(app.place).home.desk("w1", "c1")
            backgroundScope.launch { desk.attend() }
            runCurrent()
            assertFalse(desk.state.value.isCloudOff)
            app.server.organizations =
                listOf(
                    organization("One").copy(workspaceCapabilities = OrganizationWorkspaceCapabilities(true, false)),
                )
            assertTrue(app.home.checkAgain())
            runCurrent()
            assertTrue(desk.state.value.isCloudOff)
        }

    @Test
    fun deliveryAndTheActivityShareOneConnection() =
        app("One") { app ->
            val activity = backgroundScope.launch { app.home.stayLive() }
            val delivery = backgroundScope.launch { app.home.stayLive() }
            runCurrent()
            assertEquals(1, app.streams.events.count { it.isOpen })
            activity.cancel()
            runCurrent()
            assertEquals(1, app.streams.events.count { it.isOpen })
            delivery.cancel()
            runCurrent()
            assertEquals(0, app.streams.events.count { it.isOpen })
        }

    @Test
    fun `an invitation shows when the app comes back on screen or is refreshed`() =
        app { app ->
            app.server.organizations = listOf(organization("One"))
            val visit = backgroundScope.launch { app.home.stayLive() }
            runCurrent()
            assertEquals("One", app.place.name)
            visit.cancel()

            app.name()
            app.start()
            assertEquals(AccountPlace.NoOrganization, app.place)
            app.server.organizations = listOf(organization("Two"))
            assertTrue(app.home.refresh())
            runCurrent()
            assertEquals("Two", app.place.name)
        }

    @Test
    fun `without any organization left the app looks for a new one`() =
        app("One") { app ->
            app.name()
            assertEquals(AccountPlace.AccessEnded("One"), app.place)
            app.server.organizations = listOf(organization("Two"))
            backgroundScope.launch { app.home.stayLive() }
            runCurrent()
            assertEquals(
                listOf("Two"),
                app.home.organizations.value
                    .map { it.name },
            )
            assertEquals(AccountPlace.AccessEnded("One"), app.place, "the person picks it")
        }

    @Test
    fun `what couldn't be read is read when the live connection is back`() =
        app("One") { app ->
            backgroundScope.launch { app.home.stayLive() }
            runCurrent()
            app.streams.events
                .last()
                .event("ready", """{"cursor":7,"features":[]}""")
            runCurrent()
            app.server.online = false
            app.streams.events
                .last()
                .end()
            assertFalse(app.home.refresh())
            advanceTimeBy(6.seconds)
            assertEquals(Connection.Reconnecting, app.home.connection.value)
            val home = assertIs<AccountPlace.Inside>(app.place).home
            assertTrue(home.state.value.isMissed)

            app.server.online = true
            advanceTimeBy(60.seconds)
            app.streams.events
                .last()
                .event("ready", """{"cursor":7,"features":[]}""")
            runCurrent()
            assertEquals(Connection.Live, app.home.connection.value)
            assertFalse(home.state.value.isMissed)
        }

    @Test
    fun `a lost connection is said only when it lasts`() =
        app("One") { app ->
            backgroundScope.launch { app.home.stayLive() }
            runCurrent()
            app.streams.events
                .last()
                .event("ready", """{"cursor":7,"features":[]}""")
            runCurrent()
            assertEquals(Connection.Live, app.home.connection.value)
            app.streams.events
                .last()
                .end()
            advanceTimeBy(1.seconds)
            assertEquals(Connection.Live, app.home.connection.value)

            app.server.online = false
            advanceTimeBy(6.seconds)
            assertEquals(Connection.Reconnecting, app.home.connection.value)
            app.isOnline.value = false
            runCurrent()
            assertEquals(Connection.Offline, app.home.connection.value)

            app.server.online = true
            app.isOnline.value = true
            advanceTimeBy(1.seconds)
            app.streams.events
                .last()
                .event("ready", """{"cursor":7,"features":[]}""")
            advanceTimeBy(6.seconds)
            assertEquals(Connection.Live, app.home.connection.value)
        }

    private companion object {
        const val API = "https://api-alpha.zeros.build"

        fun organization(name: String) =
            Organization(
                id = name,
                name = name,
                logo = null,
                role = "member",
                isPersonal = false,
                workspaceCapabilities = OrganizationWorkspaceCapabilities(local = true, cloud = true),
                seat = "pro",
            )
    }
}
