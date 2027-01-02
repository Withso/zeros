package build.zeros.core

import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.net.URI
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

private const val ORGANIZATION = "22222222-2222-4222-8222-222222222222"

@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceListsTest {
    @Test
    fun `reads every page and changes the list once`() =
        runTest {
            val phone = ListPhone(this)
            val lists = phone.start()
            val second = CompletableDeferred<String>()
            phone.answer("active", page("a", "b", next = "2"))
            phone.answers["active/2"] = { second.await() }

            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()
            assertNull(lists.active.workspaces)
            assertTrue(lists.active.isLoading)

            second.complete(page("c", "b"))
            load.join()
            assertEquals(listOf("a", "b", "c"), lists.active.names)
            assertEquals(phone.now, lists.active.readAt)
            assertFalse(lists.active.isLoading)
        }

    @Test
    fun `a page that names itself ends the list`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", next = "1"))
            phone.answer("active/1", page("b", next = "1"))

            assertEquals(listOf("a", "b"), phone.start().loaded().names)
            assertEquals(2, phone.asked.size)
        }

    @Test
    fun `two who ask at once wait for one answer`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            val lists = phone.start()

            repeat(2) { launch { lists.load(ArchivedFilter.Exclude) } }
            runCurrent()

            assertEquals(listOf("a"), lists.active.names)
            assertEquals(1, phone.asked.size)
        }

    @Test
    fun `a read that fails keeps what was read before`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            val lists = phone.start()
            lists.loaded()

            for ((status, reason) in listOf(null to "Unreachable", 503 to "Unreachable", 403 to "Refused")) {
                phone.fail("active", status)
                val list = lists.loaded()
                assertEquals(listOf("a"), list.names)
                assertEquals(reason, list.failure?.reason?.name)
            }
            phone.answer("active", "{}")
            assertEquals(CloudFailure.Reason.Unreadable, lists.loaded().failure?.reason)

            phone.answer("active", page("b"))
            assertEquals(listOf("b"), lists.loaded().names)
            assertNull(lists.active.failure)
        }

    @Test
    fun `an answer about another organization is not used`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a").replace(ORGANIZATION, "33333333-3333-4333-8333-333333333333"))

            val list = phone.start().loaded()
            assertNull(list.workspaces)
            assertEquals(CloudFailure.Reason.Unreadable, list.failure?.reason)
        }

    @Test
    fun `without a connection a later start opens on the saved copy`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            phone.start().loaded()
            val read = phone.now

            phone.now = read.plusSeconds(3600)
            phone.fail("active")
            val lists = phone.start()
            val list = lists.loaded()
            assertEquals(listOf("a", "b"), list.names)
            assertTrue(list.isSaved)
            assertEquals(read, list.readAt)
            assertNull(
                lists
                    .also { it.load(ArchivedFilter.Only) }
                    .state.value.archived.workspaces,
            )

            phone.answer("active", page("b"))
            assertEquals(listOf("b"), lists.loaded().names)
            assertFalse(lists.active.isSaved)
        }

    @Test
    fun `a refusal ends the saved copy for good`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            phone.start().loaded()

            phone.fail("active")
            val lists = phone.start()
            assertEquals(listOf("a"), lists.loaded().names)
            phone.fail("active", 404)
            assertNull(phone.start().loaded().workspaces)
            assertNull(lists.loaded().workspaces)
            assertEquals(404, lists.active.failure?.status)

            phone.fail("active")
            assertNull(phone.start().loaded().workspaces)
        }

    @Test
    fun `the saved copy is there while the first answer is under way, and only to show`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            phone.start().loaded()

            val slow = CompletableDeferred<String>()
            phone.answers["active"] = { slow.await() }
            val lists = phone.start()
            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()
            assertEquals(listOf("a", "b"), lists.active.earlier?.map { it.name })
            assertNull(lists.active.workspaces, "nobody takes the copy for an answer")
            assertNull(lists.state.value.find(id("a")))

            lists.remove(id("a"))
            phone.answer("c", one("c"))
            lists.changed(id("c"))
            runCurrent()
            assertEquals(listOf("c", "b"), lists.active.earlier?.map { it.name })

            slow.complete(page("b", "d"))
            load.join()
            assertEquals(listOf("c", "b", "d"), lists.active.names)
            assertNull(lists.active.earlier)
        }

    @Test
    fun `the saved copy stays when the first answer can't be read`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            phone.start().loaded()
            phone.answer("active", "{}")
            val list = phone.start().loaded()
            assertEquals(listOf("a"), list.names)
            assertTrue(list.isSaved)
            assertEquals(CloudFailure.Reason.Unreadable, list.failure?.reason)
        }

    @Test
    fun `a first answer that refuses ends the saved copy for good`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            phone.start().loaded()
            phone.fail("active", 404)
            val list = phone.start().loaded()
            assertNull(list.workspaces)
            assertNull(list.earlier)

            phone.fail("active")
            assertNull(phone.start().loaded().workspaces)
        }

    @Test
    fun `a workspace found archived leaves the active list at once`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            phone.answer("archived", page("b", archived = true))
            val lists = phone.start()

            lists.load(ArchivedFilter.Exclude)
            lists.load(ArchivedFilter.Only)
            assertEquals(listOf("a"), lists.active.names)
            assertEquals(listOf("b"), lists.state.value.archived.names)
        }

    @Test
    fun `a removed workspace comes back only with a later answer`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()

            val late = CompletableDeferred<String>()
            phone.answers["active"] = { late.await() }
            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()
            lists.remove(id("a").uppercase())
            assertEquals(listOf("b"), lists.active.names)
            late.complete(page("a", "b"))
            load.join()
            assertEquals(listOf("b"), lists.active.names)

            phone.fail("active")
            assertEquals(listOf("b"), phone.start().loaded().names)

            phone.answer("active", page("a", "b"))
            assertEquals(listOf("a", "b"), lists.loaded().names)
        }

    @Test
    fun `a removed workspace isn't in the saved copy either`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()
            phone.fail("active")

            val later = phone.start()
            later.remove(id("b"))
            assertEquals(listOf("a"), later.loaded().names)
            lists.remove(id("a"))
            assertEquals(listOf("b"), phone.start().loaded().names)
        }

    @Test
    fun `a slow answer never replaces a newer one`() =
        runTest {
            val phone = ListPhone(this)
            val slow = CompletableDeferred<String>()
            phone.answers["active"] = { slow.await() }
            phone.answer("archived", page("a", archived = true))
            val lists = phone.start()

            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()
            lists.load(ArchivedFilter.Only)
            slow.complete(page("a", "b"))
            load.join()

            assertEquals(listOf("b"), lists.active.names)
            assertEquals(listOf("a"), lists.state.value.archived.names)
        }

    @Test
    fun `a changed workspace is read alone, and again when it changes meanwhile`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()
            phone.asked.clear()

            val slow = CompletableDeferred<String>()
            phone.answers["b"] = { slow.await() }
            lists.changed(id("b").uppercase())
            runCurrent()
            phone.answer("b", one("b", title = "second"))
            repeat(2) { lists.changed(id("b")) }
            runCurrent()
            assertEquals(listOf("b"), phone.asked)
            slow.complete(one("b", title = "first"))
            runCurrent()

            assertEquals(listOf("b", "b"), phone.asked)
            assertEquals(listOf("a", "b"), lists.active.names)
            assertEquals(
                "second",
                lists.active.workspaces
                    ?.last()
                    ?.title,
            )
            phone.fail("active")
            val copy = phone.start().loaded()
            assertEquals("second", copy.workspaces?.last()?.title)
        }

    @Test
    fun `a new workspace comes first, and stays when an older answer doesn't have it`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            phone.answer("archived", page())
            val lists = phone.start()
            lists.loaded()
            lists.load(ArchivedFilter.Only)
            val slow = CompletableDeferred<String>()
            phone.answers["active"] = { slow.await() }
            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()

            phone.answer("b", one("b"))
            lists.changed(id("b"))
            runCurrent()
            assertEquals(listOf("b", "a"), lists.active.names)
            slow.complete(page("a"))
            load.join()
            assertEquals(listOf("b", "a"), lists.active.names)

            phone.answer("b", one("b", archived = true))
            lists.changed(id("b"))
            runCurrent()
            assertEquals(listOf("a"), lists.active.names)
            assertEquals(listOf("b"), lists.state.value.archived.names)
        }

    @Test
    fun `a changed workspace that isn't there any more goes, but not for lack of an answer`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()

            phone.fail("b", 503)
            lists.changed(id("b"))
            runCurrent()
            assertEquals(listOf("a", "b"), lists.active.names)
            phone.fail("b", 404)
            lists.changed(id("b"))
            advanceTimeBy(3.seconds)
            assertEquals(listOf("a"), lists.active.names)

            phone.answers["a"] = { throw refusal(409, "team_ownership_required") }
            lists.changed(id("a"))
            runCurrent()
            assertEquals(emptyList(), lists.active.names)
        }

    @Test
    fun `a change that couldn't be read is read later, less and less often`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()
            phone.asked.clear()

            phone.fail("b")
            phone.answer("a", one("a", title = "new"))
            lists.changed(id("b"))
            lists.changed(id("a"))
            advanceTimeBy(5.minutes)
            assertTrue(phone.asked.size in 8..12, "${phone.asked}")
            assertEquals("new", lists.active.title("a"))

            phone.answer("b", one("b", title = "new"))
            advanceTimeBy(1.minutes)
            assertEquals("new", lists.active.title("b"))
            phone.asked.clear()
            advanceTimeBy(5.minutes)
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `many changes that couldn't be read are read later as well`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            val lists = phone.start()
            lists.loaded()

            phone.fail("active", 503)
            for (name in listOf("a", "b", "c", "d", "e", "f")) lists.changed(id(name))
            runCurrent()
            assertEquals(listOf("a"), lists.active.names)
            phone.answer("active", page("a", "b"))
            advanceTimeBy(3.seconds)
            assertEquals(listOf("a", "b"), lists.active.names)
        }

    @Test
    fun `a late word that a workspace is gone doesn't outweigh a newer list`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            val lists = phone.start()
            val slow = CompletableDeferred<Unit>()
            phone.answers["a"] = {
                slow.await()
                throw refusal(404, "workspace_not_found")
            }
            lists.changed(id("a"))
            runCurrent()
            lists.loaded()
            slow.complete(Unit)
            runCurrent()
            assertEquals(listOf("a"), lists.active.names)
        }

    @Test
    fun `one workspace read alone doesn't make the saved list newer`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()
            val read = phone.now

            phone.now = read.plusSeconds(3600)
            phone.answer("b", one("b"))
            lists.changed(id("b"))
            runCurrent()
            phone.fail("active")
            assertEquals(read, phone.start().loaded().readAt)
        }

    @Test
    fun `a workspace read alone stays when the list then opens on the saved copy`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            phone.start().loaded()

            val slow = CompletableDeferred<Unit>()
            phone.answers["active"] = {
                slow.await()
                throw IOException()
            }
            phone.answer("b", one("b"))
            val lists = phone.start()
            val load = launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()
            lists.changed(id("b"))
            runCurrent()
            slow.complete(Unit)
            load.join()
            assertEquals(listOf("b", "a"), lists.active.names)
        }

    @Test
    fun `an answer about a workspace that was removed meanwhile is not used`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a", "b"))
            val lists = phone.start()
            lists.loaded()
            val slow = CompletableDeferred<String>()
            phone.answers["b"] = { slow.await() }
            lists.changed(id("b"))
            runCurrent()
            lists.remove(id("b"))
            slow.complete(one("b"))
            runCurrent()
            assertEquals(listOf("a"), lists.active.names)
        }

    @Test
    fun `a slow answer about one workspace never replaces a newer list`() =
        runTest {
            val phone = ListPhone(this)
            phone.answer("active", page("a"))
            val lists = phone.start()
            val slow = CompletableDeferred<String>()
            phone.answers["a"] = { slow.await() }
            lists.changed(id("a"))
            runCurrent()
            lists.loaded()
            slow.complete(one("a", title = "old"))
            runCurrent()
            assertNull(
                lists.active.workspaces
                    ?.single()
                    ?.title,
            )
        }

    @Test
    fun `many changes read the lists that were asked for`() =
        runTest {
            val phone = ListPhone(this)
            phone.fail("active")
            val lists = phone.start()
            lists.loaded()
            phone.answer("active", page("a"))
            phone.asked.clear()

            for (name in listOf("a", "b", "c", "d", "e", "f", "g")) lists.changed(id(name))
            runCurrent()
            assertEquals(listOf("active"), phone.asked)
            assertEquals(listOf("a"), lists.active.names)
        }

    @Test
    fun `a refresh reads after it was asked, not only before`() =
        runTest {
            val phone = ListPhone(this)
            val slow = CompletableDeferred<String>()
            phone.answers["active"] = { slow.await() }
            val lists = phone.start()
            launch { lists.load(ArchivedFilter.Exclude) }
            runCurrent()

            val refresh = launch { lists.refresh() }
            runCurrent()
            phone.answer("active", page("a", "b"))
            slow.complete(page("a"))
            refresh.join()
            assertEquals(listOf("a", "b"), lists.active.names)
            assertEquals(2, phone.asked.size)
        }

    private suspend fun WorkspaceLists.loaded(): WorkspaceList {
        load(ArchivedFilter.Exclude)
        return active
    }

    private val WorkspaceLists.active: WorkspaceList get() = state.value.active

    private val WorkspaceList.names: List<String>? get() = workspaces?.map { it.name }

    private fun WorkspaceList.title(name: String): String? = workspaces?.first { it.name == name }?.title

    private fun refusal(
        status: Int,
        code: String,
    ) = HttpResponse(status, emptyMap(), """{"error":{"code":"$code"}}""".encodeToByteArray()).exception(Instant.EPOCH)
}

/** One phone: what it saved, and the lists started on it again and again. */
private class ListPhone(
    private val test: TestScope,
) {
    val answers = mutableMapOf<String, suspend () -> String>()
    val asked = mutableListOf<String>()
    var now: Instant = Instant.ofEpochSecond(1_766_000_000)

    private val saved = FakeSavedReads()
    private val clock =
        object : Clock() {
            override fun getZone() = ZoneOffset.UTC

            override fun withZone(zone: java.time.ZoneId) = this

            override fun instant() = now
        }

    fun start() =
        WorkspaceLists(
            account = AccountKey("alpha", "dana"),
            organizationId = ORGANIZATION,
            client = CloudClient("https://api.example.com", ::send),
            saved = saved,
            scope = test.backgroundScope,
            clock = clock,
        )

    fun answer(
        list: String,
        body: String,
    ) {
        answers[list] = { body }
    }

    /** Without a status, no answer comes. */
    fun fail(
        list: String,
        status: Int? = null,
    ) {
        answers[list] = {
            throw status?.let { HttpResponse(it, emptyMap(), ByteArray(0)).exception(now) } ?: IOException()
        }
    }

    private suspend fun send(request: HttpRequest): HttpResponse {
        val uri = URI(request.url)
        val path = uri.path.removePrefix("/v1/cloud-v2/workspaces")
        assertEquals("1", request.headers["X-Zeros-Team-Sharing"])
        val name =
            if (path.isEmpty()) {
                val query = uri.query.split("&").associate { it.substringBefore("=") to it.substringAfter("=") }
                val list = if (query["archived"] == "only") "archived" else "active"
                listOfNotNull(list, query["cursor"]).joinToString("/")
            } else {
                assertEquals("/${id(path.takeLast(1))}", path)
                path.takeLast(1)
            }
        asked += name
        val body = (answers[name] ?: throw IOException())()
        return HttpResponse(200, emptyMap(), body.encodeToByteArray())
    }
}

internal class FakeSavedReads : SavedReads {
    private val saved = mutableMapOf<Pair<SavedReadOwner, String>, SavedRead>()

    /** What a read waits for. */
    var gate = CompletableDeferred(Unit)

    override suspend fun read(
        account: AccountKey,
        owner: SavedReadOwner,
        name: String,
    ): SavedRead? {
        gate.await()
        return saved[owner to name]
    }

    override suspend fun readWorkspaces(
        account: AccountKey,
        organizationId: String,
        name: String,
    ): Map<WorkspaceAddress, SavedRead> =
        buildMap {
            for ((key, read) in saved) {
                val address = (key.first as? SavedReadOwner.Workspace)?.address
                if (address?.organizationId == organizationId && key.second == name) put(address, read)
            }
        }

    override suspend fun save(
        account: AccountKey,
        changes: List<SavedReadChange>,
        at: Instant,
    ) {
        for ((owner, name, value) in changes) {
            if (value == null) saved -= owner to name else saved[owner to name] = SavedRead(value, at)
        }
    }
}

/** A readable ID for each one-letter name. */
private fun id(name: String): String = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa$name"

private fun page(
    vararg names: String,
    next: String? = null,
    archived: Boolean = false,
): String {
    val workspaces = names.map { workspace(it, archived) }
    return WireJson.encodeToString(WorkspaceListResponse(workspaces, teamSharing = 1, nextCursor = next))
}

private fun one(
    name: String,
    title: String? = null,
    archived: Boolean = false,
): String = WireJson.encodeToString(WorkspaceResponse(workspace(name, archived).copy(title = title)))

private fun workspace(
    name: String,
    archived: Boolean,
): Workspace {
    val template = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first()
    return template.copy(id = id(name), name = name, archivedAt = "2026-01-02T00:00:00.000Z".takeIf { archived })
}
