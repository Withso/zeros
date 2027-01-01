package build.zeros.core.composer

import build.zeros.core.composer.FakeWorkspace.Trouble
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class UploadsTest {
    /** Four bytes go in one request. */
    private class Phone(
        private val test: TestScope,
    ) {
        val workspace = FakeWorkspace(test.backgroundScope)
        val files = FakeFiles()
        val uploads =
            Uploads(
                FakeWorkspace.WORKSPACE,
                workspace,
                files,
                test.backgroundScope,
                StandardTestDispatcher(test.testScheduler),
                chunkBytes = 4,
            )

        fun keep(vararg tiles: Tile) {
            uploads.keep("chat", tiles.asList())
            test.runCurrent()
        }

        fun state(id: String) = uploads.states.value[id]

        /** One request is answered, and the next one waits for its answer. */
        fun answer() {
            val before = workspace.answers
            workspace.answers = CompletableDeferred()
            before.complete(Unit)
            test.runCurrent()
        }

        fun hold() {
            workspace.answers = CompletableDeferred()
        }

        fun go(link: LinkState) {
            workspace.state.value = link
            test.runCurrent()
        }

        fun assertArrived(tile: Tile) {
            val path = ".context/attachments/${tile.id}/${tile.id}.bin"
            assertEquals(TileState.Ready(path, "${FakeWorkspace.TOP}/$path"), state(tile.id))
            assertContentEquals(files.places["/files/${tile.id}"], workspace.files[path])
            assertEquals(0, workspace.partCount)
        }

        fun assertAsked(vararg requests: String) {
            assertEquals(requests.toList(), workspace.asked)
            workspace.asked.clear()
        }
    }

    private fun phone(test: suspend TestScope.(Phone) -> Unit) = runTest { test(Phone(this)) }

    @Test
    fun aConfirmedChecksumRecoversAnExpiredReceiptWithoutUploadingTwice() =
        phone { phone ->
            val film = phone.files.tile("film", size = 10)
            phone.keep(film)
            phone.assertArrived(film)
            phone.keep()
            advanceTimeBy(6.minutes)
            phone.workspace.confirmsChecksum = true
            phone.uploads.resume("queued", listOf(film))
            runCurrent()
            phone.assertArrived(film)
            assertEquals(listOf(0L, 4L, 8L), phone.workspace.offsets)
        }

    @Test
    fun aLostReceiptNeedsMatchingBytesEvenWithTheSameNameAndSize() =
        phone { phone ->
            val film = phone.files.tile("film", size = 10)
            phone.keep(film)
            phone.assertArrived(film)
            phone.keep()
            advanceTimeBy(6.minutes)
            phone.files.places
                .getValue("/files/film")
                .fill(8)
            phone.uploads.resume("queued", listOf(film))
            runCurrent()
            val ready = phone.state("film") as TileState.Ready
            assertContentEquals(phone.files.places["/files/film"], phone.workspace.files[ready.path])
            assertEquals(2, phone.workspace.files.size)
        }

    @Test
    fun aRejectedChecksumGetsANewUploadAndLeavesTheOtherFileAlone() =
        phone { phone ->
            val film = phone.files.tile("film", size = 10)
            phone.keep(film)
            phone.assertArrived(film)
            val old =
                phone.workspace.files.values
                    .single()
            phone.keep()
            advanceTimeBy(1.minutes)
            old.fill(99)
            phone.uploads.resume("queued", listOf(film))
            advanceTimeBy(3.seconds)
            val ready = phone.state("film") as TileState.Ready
            assertContentEquals(phone.files.places["/files/film"], phone.workspace.files[ready.path])
            assertEquals(2, phone.workspace.files.size)
            assertEquals(
                2,
                phone.workspace.uploadIds
                    .toSet()
                    .size,
            )
        }

    @Test
    fun `a new process starts over after five minutes on an older worker`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.workspace.retention = 5.minutes
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.uploads.stop(film.id)
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            advanceTimeBy(6.minutes)
            val fresh =
                Uploads(
                    FakeWorkspace.WORKSPACE,
                    phone.workspace,
                    phone.files,
                    backgroundScope,
                    StandardTestDispatcher(testScheduler),
                    chunkBytes = 4,
                )
            fresh.resume("queued", listOf(film))
            runCurrent()
            phone.assertAsked("film?", "film?", "film 0+4", "film 4+4", "film 8+4")
            assertEquals(TileState.Ready::class, fresh.states.value[film.id]?.let { it::class })
            assertContentEquals(
                phone.files.places["/files/film"],
                phone.workspace.files.values
                    .single(),
            )
        }

    @Test
    fun `a new process resumes from the workers confirmed offset even after a long break`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.workspace.retention = 24.hours
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.uploads.stop(film.id)
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            advanceTimeBy(23.hours + 59.minutes)
            val fresh =
                Uploads(
                    FakeWorkspace.WORKSPACE,
                    phone.workspace,
                    phone.files,
                    backgroundScope,
                    StandardTestDispatcher(testScheduler),
                    chunkBytes = 4,
                )
            fresh.resume("queued", listOf(film))
            runCurrent()
            phone.assertAsked("film?", "film 8+4")
            assertEquals(TileState.Ready::class, fresh.states.value[film.id]?.let { it::class })
            assertContentEquals(
                phone.files.places["/files/film"],
                phone.workspace.files.values
                    .single(),
            )
        }

    @Test
    fun `a changed file of the same size cannot complete the old upload`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.go(LinkState.Opening)
            phone.files.places
                .getValue("/files/film")
                .fill(12)
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            phone.go(LinkState.Open)
            phone.assertArrived(film)
            assertEquals(listOf(0L, 4L, 0L, 4L, 8L), phone.workspace.offsets)
        }

    @Test
    fun `without a checked position a retry starts from zero`() =
        phone { phone ->
            phone.workspace.checked = false
            val tile = phone.files.tile("clip", size = 12)
            phone.workspace.troubles += listOf(Trouble.None, Trouble.None, Trouble.None, Trouble.LostAnswer)
            phone.keep(tile)
            advanceTimeBy(2.seconds)
            phone.assertArrived(tile)
            assertEquals(listOf(0L, 4L, 0L, 4L, 8L), phone.workspace.offsets)
        }

    @Test
    fun `a saved message can resume with only its tiles and recover a lost receipt`() =
        phone { phone ->
            val tile = phone.files.tile("one", size = 3)
            val path = ".context/attachments/one/one.bin"
            phone.workspace.files[path] = phone.files.places.getValue("/files/one")
            phone.uploads.resume("queued", listOf(tile))
            runCurrent()
            phone.assertArrived(tile)
            phone.assertAsked("one?")
        }

    @Test
    fun `a file goes up in pieces and says how far it is`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 10)
            phone.hold()
            phone.keep(film)
            // It could be there since before the app was closed.
            phone.assertAsked("film?")
            assertEquals(TileState.Uploading(0), phone.state("film"))
            phone.answer()
            phone.answer()
            assertEquals(TileState.Uploading(4), phone.state("film"))
            phone.answer()
            assertEquals(TileState.Uploading(8), phone.state("film"))
            phone.answer()
            phone.assertAsked("film 0+4", "film 4+4", "film 8+2")
            phone.assertArrived(film)
        }

    @Test
    fun `a tile that became another file starts over`() =
        phone { phone ->
            val old = phone.files.tile("film", size = 10)
            phone.hold()
            phone.keep(old)
            phone.answer()
            phone.answer()
            assertEquals(TileState.Uploading(4), phone.state("film"))

            val new = phone.files.tile("film", size = 3)
            phone.keep(new)
            repeat(3) { phone.answer() }
            phone.assertArrived(new)
        }

    @Test
    fun `a saved size smaller than the copy cannot send just the first bytes`() =
        phone { phone ->
            val unknown = phone.files.tile("notes", size = 0)
            val short = phone.files.tile("short", size = 3)
            phone.files.places["/files/notes"] = "Read this".encodeToByteArray()
            phone.files.places["/files/short"] = "Read this".encodeToByteArray()
            phone.uploads.resume("chat", listOf(unknown, short))
            runCurrent()
            phone.assertAsked()
            assertEquals(TileState.Failed, phone.state("notes"))
            assertEquals(TileState.Failed, phone.state("short"))
            assertEquals(emptyMap(), phone.workspace.files)
        }

    @Test
    fun `small, empty and pasted ones take one request`() =
        phone { phone ->
            val small = phone.files.tile("small", size = 4)
            val empty = phone.files.tile("empty", size = 0)
            val paste = Tile("paste", TileContent.PastedText("né", "Pasted text 09.41.07.txt"))
            phone.keep(small, empty, paste)
            phone.assertAsked("small 0+4", "empty 0+0", "paste 0+3")
            phone.assertArrived(small)
            phone.assertArrived(empty)
            val path = ".context/attachments/paste/Pasted_text_09.41.07.txt"
            assertEquals(
                "né",
                phone.workspace.files
                    .getValue(path)
                    .decodeToString(),
            )
        }

    @Test
    fun `two go at a time in the order of the tiles`() =
        phone { phone ->
            val (a, b, c, d) = listOf("a", "b", "c", "d").map { phone.files.tile(it, size = 4) }
            phone.hold()
            phone.keep(a, b, c, d)
            phone.assertAsked("a 0+4", "b 0+4")
            assertEquals(listOf(TileState.Waiting, TileState.Waiting), listOf("c", "d").map(phone::state))
            assertEquals(WaitsFor.Turn, phone.uploads.waitsFor.value)

            // A person moved it to the front.
            phone.keep(d, a, b, c)
            phone.answer()
            phone.assertAsked("d 0+4", "c 0+4")
            phone.answer()
            listOf(a, b, c, d).forEach(phone::assertArrived)
        }

    @Test
    fun `only files and pasted text go, and only those that still have to`() =
        phone { phone ->
            val quote = Tile("quote", TileContent.Quote("message", "words"), TileState.Ready())
            val there = phone.files.tile("there").copy(state = TileState.Ready("path"))
            val large = phone.files.tile("large").copy(state = TileState.TooLarge)
            phone.keep(quote, there, large)
            phone.assertAsked()
            assertEquals(emptyMap(), phone.uploads.states.value)
        }

    @Test
    fun `it goes on where it stopped when the network broke`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.go(LinkState.Opening)
            assertEquals(TileState.Waiting, phone.state("film"))
            assertEquals(WaitsFor.Connection, phone.uploads.waitsFor.value)
            phone.workspace.asked.clear()

            advanceTimeBy(4.minutes)
            phone.assertAsked()
            phone.go(LinkState.Open)
            assertEquals(TileState.Uploading(4), phone.state("film"))
            phone.workspace.answers.complete(Unit)
            runCurrent()
            // The answer to the second piece was on its way when it broke.
            phone.assertAsked("film?", "film 8+4")
            phone.assertArrived(film)
        }

    @Test
    fun `a break never counts as a try`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.keep(film)
            phone.assertArrived(film)
            val other = phone.files.tile("other", size = 12)
            repeat(20) {
                phone.workspace.troubles += List(9) { Trouble.LostRequest }
                phone.keep(other)
                advanceTimeBy(500.milliseconds)
                phone.go(LinkState.Opening)
                advanceTimeBy(1.minutes)
                phone.workspace.troubles.clear()
                phone.workspace.troubles += List(9) { Trouble.LostRequest }
                phone.go(LinkState.Open)
                assertEquals(TileState.Uploading(0), phone.state("other"))
            }
            phone.go(LinkState.Opening)
            phone.workspace.troubles.clear()
            phone.go(LinkState.Open)
            phone.assertArrived(other)
        }

    @Test
    fun `it starts over when the workspace forgot the part it had`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.go(LinkState.Opening)
            advanceTimeBy(6.minutes)
            assertEquals(0, phone.workspace.partCount)
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            phone.go(LinkState.Open)
            phone.assertAsked("film?", "film 0+4", "film 4+4", "film 8+4")
            phone.assertArrived(film)
        }

    @Test
    fun `an answer that was lost doesn't send the file twice`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 10)
            phone.workspace.troubles += listOf(Trouble.None, Trouble.LostAnswer, Trouble.None)
            phone.workspace.troubles += listOf(Trouble.None, Trouble.LostAnswer)
            phone.keep(film)
            phone.assertAsked("film?", "film 0+4")
            advanceTimeBy(1.seconds)
            runCurrent()
            // The first piece had arrived, and so had the last one.
            phone.assertAsked("film?", "film 4+4", "film 8+2")
            advanceTimeBy(1.seconds)
            runCurrent()
            phone.assertAsked("film?")
            phone.assertArrived(film)
        }

    @Test
    fun `a small file whose answer was lost is asked for`() =
        phone { phone ->
            val page = phone.files.tile("page", size = 3)
            phone.workspace.troubles += Trouble.LostAnswer
            phone.keep(page)
            advanceTimeBy(1.seconds)
            runCurrent()
            phone.assertAsked("page 0+3", "page?")
            phone.assertArrived(page)
        }

    @Test
    fun `it tries three times by itself, then a person can try again`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            val next = phone.files.tile("next", size = 4)
            phone.workspace.troubles += listOf(Trouble.None, Trouble.None) + List(8) { Trouble.LostRequest }
            phone.keep(film)
            for ((asked, pause) in listOf(3, 1, 1, 1).zip(listOf(1, 4, 16, 1))) {
                assertEquals(asked, phone.workspace.asked.size)
                phone.workspace.asked.clear()
                advanceTimeBy(pause.seconds)
                assertEquals(TileState.Uploading(4), phone.state("film"))
                runCurrent()
            }
            assertEquals(TileState.Failed, phone.state("film"))
            advanceTimeBy(1.minutes)
            phone.assertAsked()

            // A person has the same tries again.
            phone.uploads.retry("film")
            advanceTimeBy(1.minutes)
            assertEquals(TileState.Failed, phone.state("film"))
            phone.assertAsked("film?", "film?", "film?", "film?")

            phone.workspace.troubles.clear()
            phone.keep(film.copy(state = TileState.Failed), next)
            phone.assertAsked("next 0+4")
            phone.uploads.retry("film")
            assertEquals(TileState.Uploading(4), phone.state("film"))
            runCurrent()
            phone.assertAsked("film?", "film 4+4", "film 8+4")
            phone.assertArrived(film)

            phone.uploads.retry("film")
            phone.uploads.retry("unknown")
            runCurrent()
            phone.assertAsked()
        }

    @Test
    fun `getting further gives new tries, but the same part again doesn't`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 40)
            phone.workspace.troubles += List(12) { listOf(Trouble.None, Trouble.None, Trouble.LostRequest) }.flatten()
            phone.keep(film)
            advanceTimeBy(5.minutes)
            phone.assertArrived(film)

            // As when the disk of the workspace is full.
            val other = phone.files.tile("other", size = 12)
            phone.workspace.troubles.clear()
            phone.workspace.troubles += List(12) { listOf(Trouble.None, Trouble.None, Trouble.Refused) }.flatten()
            phone.workspace.asked.clear()
            phone.keep(other)
            advanceTimeBy(5.minutes)
            assertEquals(TileState.Failed, phone.state("other"))
            assertEquals(4, phone.workspace.asked.count { it == "other 0+4" })
        }

    @Test
    fun `a failed one from the last launch waits for the person`() =
        phone { phone ->
            phone.keep(phone.files.tile("film").copy(state = TileState.Failed))
            assertEquals(TileState.Failed, phone.state("film"))
            phone.assertAsked()
            phone.uploads.retry("film")
            runCurrent()
            assertEquals(4, phone.workspace.asked.size)
        }

    @Test
    fun `a file that is gone from the phone is not found`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.files.places.clear()
            phone.workspace.answers.complete(Unit)
            runCurrent()
            assertEquals(TileState.Failed, phone.state("film"))
            assertEquals(0, phone.workspace.partCount)

            // Its copy is shorter than it was.
            val cut = phone.files.tile("cut", size = 3)
            phone.files.places["/files/cut"] = ByteArray(2)
            phone.keep(cut)
            assertEquals(TileState.Failed, phone.state("cut"))

            // The app was closed before it knew that this one had arrived.
            val page = phone.files.tile("page", size = 3)
            phone.keep(page)
            phone.keep()
            advanceTimeBy(1.minutes)
            phone.files.places.clear()
            phone.keep(page)
            assertEquals(TileState.Ready::class, phone.state("page")?.let { it::class })
        }

    @Test
    fun `a file that can't be read now gets its tries`() =
        phone { phone ->
            val page = phone.files.tile("page", size = 3)
            phone.files.failures = 2
            phone.keep(page)
            advanceTimeBy(6.seconds)
            phone.assertArrived(page)
        }

    @Test
    fun `nothing is sent while offline or while the workspace sleeps, and nothing fails`() =
        phone { phone ->
            for (state in listOf(LinkState.Opening, LinkState.Asleep)) {
                phone.go(state)
                val tile = phone.files.tile("$state")
                phone.keep(tile)
                advanceTimeBy(60.minutes)
                assertEquals(TileState.Waiting, phone.state("$state"))
                val waitsFor = if (state == LinkState.Asleep) WaitsFor.Workspace else WaitsFor.Connection
                assertEquals(waitsFor, phone.uploads.waitsFor.value)
                phone.assertAsked()

                phone.go(LinkState.Open)
                assertEquals(WaitsFor.Turn, phone.uploads.waitsFor.value)
                phone.assertArrived(tile)
                phone.workspace.asked.clear()
            }
        }

    @Test
    fun `taking a tile away stops it, and the workspace forgets its part`() =
        phone { phone ->
            val (film, a, b) = listOf("film", "a", "b").map { phone.files.tile(it, size = 12) }
            phone.hold()
            phone.keep(film, a, b)
            repeat(2) { phone.answer() }
            phone.workspace.asked.clear()

            phone.keep(a, b)
            phone.assertAsked("b?")
            assertEquals(2, phone.workspace.partCount)
            advanceTimeBy(10.seconds)
            runCurrent()
            phone.assertAsked("film ×")
            assertNull(phone.state("film"))
            assertEquals(1, phone.workspace.partCount)
            phone.workspace.answers.complete(Unit)
            runCurrent()
            assertEquals(
                setOf("a", "b"),
                phone.workspace.files.keys
                    .map { it.split("/")[2] }
                    .toSet(),
            )
        }

    @Test
    fun `a tile that comes back in time goes on where it was`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.keep()
            assertEquals(TileState.Waiting, phone.state("film"))
            advanceTimeBy(9.seconds)
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            phone.keep(film)
            phone.assertAsked("film?", "film 8+4")
            advanceTimeBy(1.minutes)
            phone.assertArrived(film)

            // Long forgotten, but the workspace still has it.
            phone.keep()
            advanceTimeBy(1.minutes)
            assertEquals(emptyMap(), phone.uploads.states.value)
            phone.keep(film)
            phone.assertAsked("film?")
            phone.assertArrived(film)
        }

    @Test
    fun `a file goes on when its message leaves the field to wait`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            phone.answer()
            phone.uploads.keep("chat", emptyList())
            phone.uploads.keep("message", listOf(film))
            advanceTimeBy(1.minutes)
            assertEquals(TileState.Uploading(0), phone.state("film"))
            phone.workspace.answers.complete(Unit)
            runCurrent()
            phone.assertArrived(film)
        }

    @Test
    fun `a workspace that has enough files under way is asked again`() =
        phone { phone ->
            val page = phone.files.tile("page", size = 3)
            phone.workspace.troubles += listOf(Trouble.Refused, Trouble.None, Trouble.Refused)
            phone.keep(page)
            advanceTimeBy(6.seconds)
            phone.assertAsked("page 0+3", "page?", "page 0+3", "page?", "page 0+3")
            phone.assertArrived(page)
        }

    @Test
    fun `an upload that was stopped waits for the person`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.uploads.stop("film")
            phone.workspace.answers.complete(Unit)
            phone.workspace.asked.clear()
            advanceTimeBy(1.minutes)
            assertEquals(TileState.Failed, phone.state("film"))
            phone.assertAsked()

            phone.uploads.retry("film")
            advanceTimeBy(1.minutes)
            phone.assertArrived(film)
            phone.uploads.stop("film")
            phone.assertArrived(film)
        }

    @Test
    fun `one that has begun goes before one that hasn't`() =
        phone { phone ->
            val film = phone.files.tile("film", size = 12)
            val late = List(2) { phone.files.tile("late$it", size = 12) }
            phone.hold()
            phone.keep(film)
            repeat(2) { phone.answer() }
            phone.go(LinkState.Opening)
            phone.workspace.answers.complete(Unit)
            phone.keep(late[0], late[1], film)
            phone.workspace.asked.clear()
            phone.hold()
            phone.go(LinkState.Open)
            phone.assertAsked("film?", "late0?")
        }

    @Test
    fun `an answer that doesn't say where the file is counts as none`() =
        phone { phone ->
            phone.workspace.saysWhere = false
            phone.keep(phone.files.tile("page", size = 3))
            advanceTimeBy(1.minutes)
            assertEquals(TileState.Failed, phone.state("page"))
        }
}
