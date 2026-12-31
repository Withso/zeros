package build.zeros.core.composer

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.chat.ChatSummary
import build.zeros.core.home.HomePhone
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.rooms.RoomCopy
import build.zeros.core.rooms.RoomServer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The chats that something shared can go to. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatPickerTest {
    /** The sessions of each workspace. */
    private val servers = mutableMapOf<String, RoomServer>()
    private var seen = WritableChats()

    private suspend fun send(request: HttpRequest): HttpResponse {
        val name = servers.keys.first { id(it) in request.url }
        // Every such server believes that its workspace is this one.
        val url = request.url.replace(id(name), id("a"))
        val answer = servers.getValue(name).send(HttpRequest(request.method, url, request.headers, request.body))
        val body = answer.body.decodeToString().replace(id("a"), id(name))
        return HttpResponse(answer.status, answer.headers, body.encodeToByteArray())
    }

    private fun mine(
        name: String,
        hour: Int = 0,
    ): Workspace = workspace(name, hour).copy(chatEdits = 1, readOnly = null, canExecute = null, canManage = null)

    private fun chats(
        name: String,
        vararg titles: String,
    ) {
        servers[name] = RoomServer().apply { titles.forEachIndexed { at, it -> add("$name$at", it, at = 1_000L - at) } }
    }

    private fun home(
        vararg workspaces: Workspace,
        test: suspend TestScope.(HomePhone) -> Unit,
    ) = runTest {
        val phone = HomePhone(this)
        phone.workspaces += workspaces
        phone.sessions = ::send
        phone.start()
        test(phone)
    }

    private fun TestScope.look(phone: HomePhone): ChatPicker {
        val picker = ChatPicker(phone.home)
        backgroundScope.launch { picker.chats.collect { seen = it } }
        runCurrent()
        return picker
    }

    private val shown get() = seen.groups?.associate { group -> group.workspace.name to group.chats.map { it.title } }

    @Test
    fun `the workspace that was active last comes first, and only where the person can write`() {
        chats("a", "Which port?")
        chats("b", "Working rows", "Easing on the desktop")
        chats("c", "Not mine")
        home(mine("a", hour = 1), mine("b", hour = 2), mine("c", hour = 3).copy(readOnly = true, canExecute = false)) {
            look(it)
            assertEquals(
                mapOf("b" to listOf("Working rows", "Easing on the desktop"), "a" to listOf("Which port?")),
                shown,
            )
            assertEquals(listOf("b", "a"), seen.groups?.map { group -> group.workspace.name })
            assertEquals(false, seen.isBusy)
            assertEquals(emptyList(), servers.getValue("c").asked)
        }
    }

    @Test
    fun `a transcript can come from a read only workspace but never from an unavailable or current workspace`() {
        chats("a", "Here")
        chats("b", "Shared notes")
        chats("c", "Unavailable")
        home(mine("a"), mine("b").copy(readOnly = true, canExecute = false), mine("c").copy(creatorUserId = null)) {
            val picker = ChatPicker(it.home, readingFrom = id("a"))
            picker.search("notes")
            backgroundScope.launch { picker.chats.collect { seen = it } }
            runCurrent()
            assertEquals(mapOf("b" to listOf("Shared notes")), shown)
            assertTrue(servers.getValue("c").asked.isEmpty())
        }
    }

    @Test
    fun `what comes later doesn't push away what is there`() {
        chats("a", "Which port?")
        chats("b", "Working rows")
        val slow = CompletableDeferred<Unit>()
        servers.getValue("b").holds["chats"] = slow
        home(mine("a", hour = 1), mine("b", hour = 2)) {
            look(it)
            assertNull(seen.groups, "a is known, but b belongs above it")
            assertTrue(seen.isBusy)
            slow.complete(Unit)
            runCurrent()
            assertEquals(listOf("b", "a"), seen.groups?.map { group -> group.workspace.name })
        }
    }

    @Test
    fun `a search has every chat of every workspace`() {
        val many = List(10) { "abcdefghij"[it].toString() }
        for (name in many) chats(name, *Array(7) { "$name chat $it" })
        home(*Array(many.size) { mine(many[it], hour = many.size - it) }) {
            val picker = look(it)
            assertEquals(8, seen.groups?.size)
            assertTrue(seen.groups.orEmpty().all { group -> group.chats.size == 5 })
            picker.search("chat")
            runCurrent()
            assertEquals(10, seen.groups?.size)
            assertTrue(seen.groups.orEmpty().all { group -> group.chats.size == 7 })
            picker.search(" ")
            runCurrent()
            assertEquals(8, seen.groups?.size)
            assertTrue(servers.values.all { server -> server.asked.count { it == "chats" } == 1 }, "each was read once")
        }
    }

    @Test
    fun `one that can't be read is read again when the person asks for it`() {
        chats("a", "Which port?")
        chats("b", "Working rows")
        servers.getValue("b").isOnline = false
        home(mine("a", hour = 1), mine("b", hour = 2)) {
            val picker = look(it)
            assertTrue(seen.hasFailed)
            assertEquals(mapOf("a" to listOf("Which port?")), shown)
            servers.getValue("b").isOnline = true
            picker.again()
            runCurrent()
            assertEquals(false, seen.hasFailed)
            assertEquals(2, seen.groups?.size)
            assertEquals(1, servers.getValue("a").asked.count { asked -> asked == "chats" })
        }
    }

    @Test
    fun `nothing known isn't the same as none`() {
        chats("a", "Which port?")
        servers.getValue("a").isOnline = false
        home(mine("a")) { phone ->
            look(phone)
            assertNull(seen.groups)
            assertTrue(seen.hasFailed)
        }
        home { phone ->
            look(phone)
            assertEquals(emptyList(), seen.groups)
            assertEquals(false, seen.hasFailed)
        }
    }

    @Test
    fun `no last chats are known before the workspaces are`() =
        runTest {
            val phone = HomePhone(this)
            phone.isOnline = false
            phone.start()
            val seen = mutableListOf<List<NamedChat>?>()
            backgroundScope.launch { phone.home.lastChats().collect { seen += it } }
            runCurrent()
            assertEquals(listOf<List<NamedChat>?>(null), seen)
        }

    @Test
    fun `the last chats are from the workspaces that were opened here`() {
        chats("a", "Which port?", "")
        chats("b", "Working rows")
        chats("c", "Never opened")
        home(mine("a", hour = 1), mine("b", hour = 2), mine("c", hour = 3)) { phone ->
            val seen = mutableListOf<List<NamedChat>?>()
            backgroundScope.launch { phone.home.lastChats().collect { seen += it } }
            runCurrent()
            assertEquals(listOf<List<NamedChat>?>(emptyList()), seen, "none was opened")
            val slow = CompletableDeferred<Unit>()
            servers.getValue("a").holds["chats"] = slow
            phone.home.show(id("a"))
            runCurrent()
            assertNull(seen.last(), "its chats aren't known yet")
            slow.complete(Unit)
            for (name in listOf("a", "b")) {
                phone.home.show(id(name))
                phone.home.rooms
                    .open(id(name))
                    .appear()
                runCurrent()
            }
            assertEquals(
                setOf("Which port?", "Working rows"),
                seen.last()?.map { it.name }?.toSet(),
                "without a name it stays out",
            )
            assertEquals(setOf(id("a"), id("b")), seen.last()?.map { it.address.workspace.workspaceId }?.toSet())
        }
    }

    @Test
    fun `a visit recorded before the first room opens still publishes its chat`() {
        chats("a", "Recent")
        home(mine("a")) { phone ->
            var targets: List<NamedChat>? = null
            backgroundScope.launch { phone.home.lastChats(byWorkspace = true).collect { targets = it } }
            phone.home.read(id("a"))
            runCurrent()
            assertEquals(emptyList(), targets)
            phone.home.rooms
                .open(id("a"))
                .appear()
            phone.home.show(id("a"))
            runCurrent()
            assertEquals(listOf("a0"), targets?.map { it.address.chatId })
        }
    }

    @Test
    fun `ranking saved chats leaves the first room read to the workspace`() {
        home(mine("a"), mine("b"), mine("c"), mine("d"), mine("e")) { phone ->
            runCurrent()

            suspend fun save(
                name: String,
                newest: String,
            ) {
                val workspace = SavedReadOwner.Workspace(requireNotNull(mine(name).address))
                val chats =
                    listOf(
                        ChatSummary("closed", "Closed", null, archived = true, updatedAt = 4),
                        ChatSummary("old", "Earlier", null, updatedAt = 1),
                        ChatSummary(newest, "New", null, updatedAt = 3),
                    )
                val copy = RoomCopy(chats, emptyMap(), emptyMap(), null)
                val change = SavedReadChange(workspace, RoomCopy.NAME, WireJson.encodeToString(copy))
                phone.saved.save(phone.account, listOf(change), phone.now)
            }

            for (name in listOf("c", "b", "a")) save(name, name)
            for (name in listOf("c", "b", "a", "d", "e")) phone.home.read(id(name))
            runCurrent()
            var last: List<NamedChat>? = null
            backgroundScope.launch { phone.home.lastChats(byWorkspace = true).collect { last = it } }
            runCurrent()
            assertEquals(listOf("a", "b", "c"), last?.map { it.address.chatId })

            // Opening this workspace for the first time must still read the newer copy.
            save("a", "later")
            val opened = phone.home.rooms.open(id("a"))
            phone.home.read(id("a"))
            runCurrent()
            assertTrue(
                opened.state.value.open
                    .orEmpty()
                    .any { it.id == "later" },
            )
            assertEquals("later", last?.first()?.address?.chatId)
        }
    }

    @Test
    fun `workspace shortcuts use the latest open chat of each recent writable workspace`() {
        for (name in listOf("a", "b", "c", "d")) chats(name, "Recent", "Earlier", "Oldest")
        home(
            mine("a"),
            mine("b"),
            mine("c"),
            mine("d"),
            mine("e").copy(readOnly = true),
            mine("f").copy(archivedAt = "2026-01-01T00:00:00Z"),
            mine("1").copy(placement = ServerValue.Known(Placement.Local)),
        ) { phone ->
            var last: List<NamedChat>? = null
            backgroundScope.launch { phone.home.lastChats(byWorkspace = true).collect { last = it } }
            runCurrent()
            for (name in listOf("d", "c", "b", "a", "e", "f", "1")) {
                phone.home.show(id(name))
                if (name in servers) {
                    phone.home.rooms
                        .open(id(name))
                        .appear()
                }
                runCurrent()
            }
            assertEquals(listOf("a", "b", "c"), last?.map { it.name })
            assertEquals(listOf("a0", "b0", "c0"), last?.map { it.address.chatId })
        }
    }
}
