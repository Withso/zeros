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
import kotlinx.coroutines.plus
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
    fun `clearing and reopening keeps the wake time without showing an empty draft or sending the time`() =
        runTest {
            val phone = Phone(this)
            phone.drafts.change(rows) { it.copy(words = Words("first"), wokeAtMillis = 1234L) }
            phone.drafts.change(rows) { it.copy(words = Words()) }
            phone.drafts.settled()
            val reopened = phone.restarted()
            assertEquals(1234L, reopened[rows].wokeAtMillis)
            assertEquals(emptyMap(), reopened.unsent.value)
            val sent = reopened[rows].copy(words = Words("new")).send()
            assertEquals(null, sent.message.wokeAtMillis)
            assertEquals(null, sent.rest.wokeAtMillis)
        }

    @Test
    fun `an empty side chat retains the context and agent until there is something to send`() =
        runTest {
            val phone = Phone(this)
            val handoff = Handoff("earlier words", AgentChoice("cursor", "model", "high", "plan"))
            phone.drafts.change(rows) { it.copy(handoff = handoff) }
            assertEquals(false, rows in phone.drafts.unsent.value)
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
    fun `only an unsent new chat remembers where to return`() =
        runTest {
            val phone = Phone(this)
            val history = Handoff("earlier words")
            phone.drafts.change(rows) { it.copy(newChatFrom = "first", handoff = history) }
            phone.drafts.settled()
            assertEquals(Draft(), phone.restarted()[rows])
            phone.drafts.change(rows) { it.copy(tiles = listOf(page)) }
            phone.drafts.settled()
            val restored = phone.restarted()[rows]
            assertEquals("first", restored.newChatFrom)
            assertEquals(history, restored.handoff)
            assertEquals(null, restored.send().message.newChatFrom)
            phone.drafts.submit(rows, restored.copy(words = Words("More"))) { true }
            assertEquals(null, phone.drafts[rows].newChatFrom)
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

            val next = address("next")
            phone.drafts.move(rows, next)
            phone.drafts.settled()
            val moved =
                tiles.map { tile ->
                    val quote = tile.content as? TileContent.Quote ?: return@map tile
                    tile.copy(content = quote.copy(chatId = rows.chatId))
                }
            assertEquals(mapOf(next to draft.copy(tiles = moved)), phone.restarted().all.value)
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
    fun `a copy can finish while the draft with an unknown size is waiting to upload`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val file = files.tile("notes", size = 26)
            val pending = file.copy(content = (file.content as TileContent.File).copy(size = 0))
            val coming = MutableStateFlow(setOf(file.id))
            val immediate = UnconfinedTestDispatcher(testScheduler)
            val uploads = Uploads(FakeWorkspace.WORKSPACE, workspace, files, backgroundScope + immediate, immediate)
            backgroundScope.launch { phone.drafts.upload(rows.workspace, uploads, coming) }
            runCurrent()

            // The draft collector hears the provider's estimate before the copy reports its actual length.
            phone.drafts.change(rows) { it.add(pending).draft }
            backgroundScope.launch {
                phone.drafts.change(rows) { it.replace(file.id, listOf(file)) }
                coming.value = emptySet()
            }
            runCurrent()

            assertEquals(listOf("notes 0+26"), workspace.asked)
            assertContentEquals(files.places.getValue("/files/notes"), workspace.files.values.single())
            assertEquals(SendState.Ready, phone.drafts[rows].sendState)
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
    fun `after a restart a moved file already received by the workspace is resolved without sending it twice`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val next = address("next")
            val file = files.tile("small", size = 4)
            val quote = Tile("quote", TileContent.Quote("message", "Which?"), TileState.Ready())
            phone.drafts.change(rows) { Draft(tiles = listOf(file, quote)) }
            workspace.answers = CompletableDeferred()
            backgroundScope.launch { phone.drafts.upload(rows.workspace, phone.uploads(workspace, files)) }
            runCurrent()
            phone.drafts.move(rows, next)
            phone.drafts.settled()
            assertEquals(1, workspace.files.size)
            val later = phone.restarted()
            workspace.answers = CompletableDeferred(Unit)
            backgroundScope.launch { later.upload(rows.workspace, phone.uploads(workspace, files)) }
            advanceTimeBy(1.minutes)
            assertEquals(SendState.Ready, later[next].sendState)
            assertEquals(TileContent.Quote("message", "Which?", rows.chatId), later[next].tiles.last().content)
            assertEquals(listOf("small 0+4", "small?"), workspace.asked)
        }

    @Test
    fun `retrying a failed tile after moving and restarting checks the receipt first`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val next = address("next")
            val file = files.tile("small", size = 4)
            val uploads = phone.uploads(workspace, files)
            workspace.answers = CompletableDeferred()
            phone.drafts.change(rows) { Draft(tiles = listOf(file)) }
            backgroundScope.launch { phone.drafts.upload(rows.workspace, uploads) }
            runCurrent()
            uploads.stop(file.id)
            runCurrent()
            phone.drafts.move(rows, next)
            phone.drafts.settled()
            workspace.answers = CompletableDeferred(Unit)
            val later = phone.restarted()
            val retry = phone.uploads(workspace, files)
            backgroundScope.launch { later.upload(rows.workspace, retry) }
            runCurrent()
            assertEquals(TileState.Failed, later[next].tiles.single().state)
            retry.retry(file.id)
            advanceTimeBy(1.minutes)
            assertEquals(SendState.Ready, later[next].sendState)
            assertEquals(listOf("small 0+4", "small?"), workspace.asked)
        }

    @Test
    fun `switching chats keeps the request in flight and the waiting and failed tiles`() =
        runTest {
            val phone = Phone(this)
            val workspace = FakeWorkspace(backgroundScope)
            val files = FakeFiles()
            val next = address("next")
            val tiles =
                listOf("one", "two", "three").map { files.tile(it, size = 4) } +
                    files.tile("four", size = 4).copy(state = TileState.Failed)
            phone.drafts.change(rows) { Draft(Words("Keep these"), tiles) }
            workspace.answers = CompletableDeferred()
            val uploads = phone.uploads(workspace, files)
            backgroundScope.launch { phone.drafts.upload(rows.workspace, uploads) }
            runCurrent()
            assertEquals(2, workspace.asked.size)
            phone.drafts.move(rows, next)
            runCurrent()
            workspace.answers.complete(Unit)
            advanceTimeBy(1.minutes)
            assertEquals(listOf("one 0+4", "two 0+4", "three 0+4"), workspace.asked)
            assertEquals(
                TileState.Failed,
                phone.drafts[next]
                    .tiles
                    .last()
                    .state,
            )
            uploads.retry("four")
            advanceTimeBy(1.minutes)
            phone.drafts.settled()
            val restored = phone.restarted()
            assertEquals(setOf(next), restored.all.value.keys)
            assertEquals(SendState.Ready, restored[next].sendState)
            assertEquals(tiles.map { it.id }, restored[next].tiles.map { it.id })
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

        override suspend fun saveDrafts(
            account: AccountKey,
            changes: Map<ChatAddress, String?>,
        ): Boolean {
            for ((chat, draft) in changes) {
                saves += "${chat.chatId} ${draft?.substringAfter("\"text\":\"")?.substringBefore('"')}"
                gate.await()
                if (draft == null) saved -= chat else saved[chat] = draft
            }
            return true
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
