package build.zeros.core.composer

import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.link.LinkState
import build.zeros.core.transcripts.Handoff
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.time.Duration.Companion.minutes

@OptIn(ExperimentalCoroutinesApi::class)
class DraftsTest {
    private val rows = address("rows")
    private val page =
        Tile("page", TileContent.File("page.png", "image/png", 9, "/files/page"), TileState.Ready("page"))

    @Test
    fun `an empty side chat retains the context and agent until there is something to send`() =
        runTest {
            val phone = Phone(this)
            val handoff = Handoff("earlier words", AgentChoice("cursor", "model", "high", "plan"))
            phone.drafts.change(rows) { it.copy(handoff = handoff) }
            phone.drafts.settled()
            val restored = phone.restarted()[rows]
            assertEquals(true, restored.isEmpty)
            assertEquals(handoff, restored.handoff)
            assertEquals(
                handoff,
                restored
                    .copy(words = Words("Hi"))
                    .send()
                    .message.handoff,
            )
        }

    @Test
    fun `a later launch has the words, pills and tiles`() =
        runTest {
            val phone = Phone(this)
            val pills =
                mapOf(
                    '\uE000' to Pill.File("phone/App/Row.swift"),
                    '\uE001' to Pill.Folder("apps/ios"),
                    '\uE002' to Pill.Command("compact"),
                    '\uE003' to Pill.Skill("zstack", "zstack", ".agents/skills/zstack/SKILL.md"),
                    '\uE004' to Pill.PullRequest(1598, "Working rows", "https://github.com/example/project/pull/1598"),
                )
            val tiles =
                listOf(
                    page,
                    Tile("film", TileContent.File("film.mp4", "video/mp4", 9, "/files/film", "/small/film", 42)),
                    Tile("paste", TileContent.PastedText("long", "Pasted text 09.41.07.txt"), TileState.Failed),
                    Tile("chat", TileContent.Chat("workspace", "chat-2", "Easing"), TileState.Ready()),
                    Tile("quote", TileContent.Quote("message", "Which size first?"), TileState.Ready()),
                    Tile("comment", TileContent.Comment("1", "Maya", "Why?", "Row.swift", 3, null), TileState.Ready()),
                    page.copy(id = "large", state = TileState.TooLarge),
                    page.copy(id = "zip", state = TileState.NotAllowed),
                    page.copy(id = "gone", state = TileState.NotFound),
                )
            val draft = Draft(Words("see \uE000\n\uE001 \uE002 \uE003 \uE004", pills), tiles)
            phone.drafts.change(rows) { draft }
            phone.drafts.change(address("empty")) { Draft(Words(" \n")) }
            phone.drafts.settled()

            assertEquals(mapOf(rows to draft), phone.restarted().all.value)
        }

    @Test
    fun `an upload that was under way starts again as waiting`() =
        runTest {
            val phone = Phone(this)
            phone.drafts.change(rows) { Draft(tiles = listOf(page.copy(state = TileState.Uploading(5)))) }
            phone.drafts.settled()
            assertEquals(
                TileState.Uploading(5),
                phone.drafts[rows]
                    .tiles
                    .single()
                    .state,
            )
            assertEquals(
                TileState.Waiting,
                phone
                    .restarted()[rows]
                    .tiles
                    .single()
                    .state,
            )

            // Only what a later launch would see is worth a save.
            phone.saved.saves.clear()
            phone.drafts.change(rows) { it.updated(mapOf("page" to TileState.Uploading(6))) }
            phone.drafts.settled()
            assertEquals(emptyList(), phone.saved.saves)
        }

    @Test
    fun `one save runs at a time, and the next one has the newest words`() =
        runTest {
            val phone = Phone(this)
            phone.drafts.restored()
            phone.saved.gate = CompletableDeferred()
            for (text in listOf("w", "wo", "wor")) phone.type(rows, text)
            phone.type(address("other"), "other")
            runCurrent()
            phone.type(rows, "work")
            runCurrent()
            assertEquals(listOf("rows wor"), phone.saved.saves)
            phone.type(rows, "working")
            phone.saved.gate.complete(Unit)
            phone.drafts.settled()
            assertEquals(listOf("rows wor", "rows working", "other other"), phone.saved.saves)

            phone.type(rows, "")
            phone.drafts.settled()
            assertEquals("rows null", phone.saved.saves.last())
        }

    @Test
    fun `what is done before the saved drafts were read is done on them`() =
        runTest {
            val phone = Phone(this)
            phone.type(rows, "old")
            phone.type(address("other"), "other")
            phone.type(address("typed"), "old")
            phone.type(address("new"), "first message")
            phone.drafts.settled()

            phone.saved.gate = CompletableDeferred()
            val drafts = phone.launched()
            drafts.change(rows) { it.add(page).draft }
            drafts.change(address("typed")) { it.copy(words = Words("new")) }
            drafts.move(address("new"), address("chat-9"))
            assertEquals(setOf(rows, address("typed")), drafts.all.value.keys)
            phone.saved.gate.complete(Unit)
            drafts.settled()

            for (each in listOf(drafts, phone.restarted())) {
                assertEquals(Draft(Words("old"), listOf(page)), each[rows])
                assertEquals("other", each[address("other")].words.text)
                assertEquals("new", each[address("typed")].words.text)
                assertEquals("first message", each[address("chat-9")].words.text)
                assertEquals(4, each.unsent.value.size)
            }
        }

    @Test
    fun `the list of chats shows how a draft begins`() =
        runTest {
            val phone = Phone(this)

            fun words(words: Words): String? {
                phone.drafts.change(rows) { it.copy(words = words) }
                return phone.drafts.unsent.value[rows]
                    ?.words
            }
            assertEquals(
                "Match this layout, and keep our colours",
                words(Words("\n Match this layout,\n\nand keep our colours ")),
            )
            val pills =
                mapOf(
                    '\uE000' to Pill.File("phone/App/Row.swift"),
                    '\uE001' to Pill.Folder("apps/ios"),
                    '\uE002' to Pill.Command("compact"),
                    '\uE003' to Pill.Skill("zeros:ui", "zeros-ui", null),
                    '\uE004' to Pill.PullRequest(1598, "Working rows", "https://github.com/example/project/pull/1598"),
                )
            assertEquals(
                "a Row.swift ios/ /compact zeros-ui #1598",
                words(Words("a \uE000 \uE001 \uE002 \uE003 \uE004\uE005", pills)),
            )
            assertEquals("a".repeat(199), words(Words("a".repeat(199) + "😀")))
            assertEquals(null, words(Words(" ")))
            // The field still has it.
            assertEquals(" ", phone.drafts[rows].words.text)

            phone.drafts.change(rows) { it.add(page).draft }
            assertEquals(UnsentDraft("", listOf(page.content)), phone.drafts.unsent.value[rows])
        }

    @Test
    fun `a workspace whose access ended leaves nothing`() =
        runTest {
            val phone = Phone(this)
            val other = address("rows", workspace = "workspace-2")
            for (chat in listOf(rows, address("more"), other)) phone.type(chat, "words")
            phone.drafts.settled()
            phone.saved.saved[address("newer")] = "{\"tiles\":[{\"id\":\"1\",\"content\":{\"type\":\"hologram\"}}]}"

            phone.saved.gate = CompletableDeferred()
            val drafts = phone.launched()
            drafts.forget(Placement.Cloud, "WORKSPACE-1")
            phone.saved.gate.complete(Unit)
            drafts.settled()
            assertEquals(setOf(other), drafts.all.value.keys)
            assertEquals(setOf(other), phone.saved.saved.keys)

            drafts.forget(Placement.Local, "workspace-2")
            drafts.settled()
            assertEquals(setOf(other), phone.saved.saved.keys)
            drafts.forget(Placement.Cloud, "workspace-2")
            phone.type(other, "again", drafts)
            drafts.settled()
            assertEquals("again", phone.restarted()[other].words.text)
        }

    @Test
    fun `a draft of a newer version of the app is left out`() =
        runTest {
            val phone = Phone(this)
            phone.type(rows, "words")
            phone.drafts.settled()
            for (text in listOf("", "{", """{"tiles":[{"id":"1","content":{"type":"hologram"}}]}""")) {
                phone.saved.saved[address("newer")] = text
                assertEquals(
                    setOf(rows),
                    phone
                        .restarted()
                        .all.value.keys,
                )
            }
        }

    @Test
    fun `an address in capitals is the same chat`() =
        runTest {
            val phone = Phone(this)
            phone.type(ChatAddress(WorkspaceAddress(Placement.Cloud, "ORG", "WORKSPACE-1"), "rows"), "words")
            assertEquals("words", phone.drafts[rows].words.text)
            assertEquals(Draft(), phone.drafts[address("ROWS")])
        }

    @Test
    fun `a file that is still being copied waits`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val coming = MutableStateFlow(setOf("film"))
            phone.drafts.change(rows) { it.add(files.tile("film", size = 4), files.tile("page", size = 4)).draft }
            val uploads = phone.uploads(workspace, files)
            backgroundScope.launch { phone.drafts.upload(rows.workspace, uploads, coming) }
            advanceTimeBy(1.minutes)
            assertEquals(listOf("page 0+4"), workspace.asked)
            assertEquals(SendState.Waiting, phone.drafts[rows].sendState)

            coming.value = emptySet()
            advanceTimeBy(1.minutes)
            assertEquals(SendState.Ready, phone.drafts[rows].sendState)
        }

    @Test
    fun `an upload that a person stops isn't started again by its draft`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            phone.drafts.change(rows) { it.add(files.tile("film", size = 12)).draft }
            val uploads = phone.uploads(workspace, files)
            workspace.answers = CompletableDeferred()
            // As on the phone, where everything runs on one thread and hears of a change at once.
            backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
                phone.drafts.upload(rows.workspace, uploads)
            }
            runCurrent()
            assertEquals(1, workspace.asked.size)

            uploads.stop("film")
            workspace.answers.complete(Unit)
            advanceTimeBy(1.minutes)
            assertEquals(1, workspace.asked.size)
            assertEquals(SendState.Blocked, phone.drafts[rows].sendState)
        }

    @Test
    fun `half an emoji doesn't take the draft with it`() =
        runTest {
            val phone = Phone(this)
            phone.drafts.change(rows) { Draft(Words("cut here \uD83D"), listOf(page)) }
            phone.drafts.settled()

            val kept = phone.restarted()[rows]
            assertEquals("cut here ?", kept.words.text)
            assertEquals(listOf(page), kept.tiles)
        }

    @Test
    fun `the files of every draft in the workspace go up and the drafts say how far they are`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val film = files.tile("film", size = 10)
            val sketch = files.tile("sketch", size = 4)
            val foreign = files.tile("foreign", size = 4)
            val other = address("other")
            val elsewhere = address("rows", workspace = "workspace-2")
            phone.drafts.change(rows) { it.add(film, page).draft }
            phone.drafts.change(other) { it.add(sketch).draft }
            phone.drafts.change(elsewhere) { it.add(foreign).draft }
            val uploads = phone.uploads(workspace, files)
            val capitals = rows.workspace.copy(workspaceId = "WORKSPACE-1")
            workspace.answers = CompletableDeferred()
            backgroundScope.launch { phone.drafts.upload(capitals, uploads) }
            runCurrent()
            assertEquals(listOf("film?", "sketch 0+4"), workspace.asked)

            // Removed, and back with the state it had then.
            val taken = checkNotNull(phone.drafts[rows].find("film"))
            assertEquals(TileState.Uploading(0), taken.tile.state)
            phone.drafts.change(rows) { it.remove("film") }
            runCurrent()
            workspace.state.value = LinkState.Opening
            runCurrent()
            phone.drafts.change(rows) { it.putBack(taken) }
            runCurrent()
            assertEquals(
                TileState.Waiting,
                phone.drafts[rows]
                    .tiles
                    .first()
                    .state,
            )
            assertEquals(SendState.Waiting, phone.drafts[rows].sendState)

            workspace.answers.complete(Unit)
            workspace.state.value = LinkState.Open
            advanceTimeBy(1.minutes)
            assertEquals(SendState.Ready, phone.drafts[rows].sendState)
            assertEquals(SendState.Ready, phone.drafts[other].sendState)
            assertEquals(SendState.Waiting, phone.drafts[elsewhere].sendState)
            assertContentEquals(files.places["/files/film"], workspace.files[".context/attachments/film/film.bin"])
            assertEquals(phone.drafts.all.value, phone.restarted().all.value)
            assertEquals(emptyMap(), uploads.states.value)

            // A draft that is gone takes its uploads with it.
            workspace.state.value = LinkState.Opening
            phone.drafts.change(rows) { it.add(files.tile("late")).draft }
            runCurrent()
            assertEquals(setOf("late"), uploads.states.value.keys)
            phone.drafts.change(rows) { Draft() }
            advanceTimeBy(1.minutes)
            assertEquals(emptyMap(), uploads.states.value)
            assertFalse(rows in phone.drafts.all.value)
        }

    private class Phone(
        private val test: TestScope,
    ) {
        val saved = FakeSavedDrafts()
        private val encoding = StandardTestDispatcher(test.testScheduler)
        val drafts = launched()

        fun launched() = Drafts(AccountKey("alpha", "me"), saved, test.backgroundScope, encoding)

        fun uploads(
            workspace: FakeWorkspace,
            files: FakeFiles,
        ) = Uploads(FakeWorkspace.WORKSPACE, workspace, files, test.backgroundScope, encoding, chunkBytes = 4)

        suspend fun restarted(): Drafts = launched().also { it.restored() }

        fun type(
            chat: ChatAddress,
            text: String,
            drafts: Drafts = this.drafts,
        ) = drafts.change(chat) { it.copy(words = it.words.copy(text = text)) }
    }

    private class FakeSavedDrafts : SavedDrafts {
        val saved = mutableMapOf<ChatAddress, String>()

        /** Each save in short, such as `chat words`. */
        val saves = mutableListOf<String>()

        /** Completes before anything is read or saved. */
        var gate: CompletableDeferred<Unit> = CompletableDeferred(Unit)

        override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> {
            gate.await()
            return saved.toMap()
        }

        override suspend fun save(
            account: AccountKey,
            chat: ChatAddress,
            draft: String?,
        ) {
            saves += "${chat.chatId} ${draft?.substringAfter("\"text\":\"")?.substringBefore('"')}"
            gate.await()
            if (draft == null) saved -= chat else saved[chat] = draft
        }

        override suspend fun eraseWorkspace(
            account: AccountKey,
            placement: Placement,
            workspaceId: String,
        ) {
            gate.await()
            saved.keys.removeAll { it.workspace.placement == placement && it.workspace.workspaceId == workspaceId }
        }
    }

    private companion object {
        fun address(
            chat: String,
            workspace: String = "workspace-1",
        ) = ChatAddress(WorkspaceAddress(Placement.Cloud, "org", workspace), chat)
    }
}
