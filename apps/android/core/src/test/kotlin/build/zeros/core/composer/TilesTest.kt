package build.zeros.core.composer

import java.time.LocalTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class TilesTest {
    private val page = file("page.png", TileState.Ready("page"))
    private val film = file("film.mp4")
    private val zip = file("assets.zip")
    private val chat = Tile("chat", TileContent.Chat("workspace", "chat-2", "Easing on the desktop"))

    @Test
    fun `the same chat has one tile in its first position with the last title`() {
        val content = chat.content as TileContent.Chat
        val renamed = Tile("second", content.copy(title = "New title"))
        val elsewhere = Tile("third", content.copy(workspaceId = "other"))
        val draft =
            Draft()
                .add(chat, page)
                .draft
                .add(renamed, elsewhere)
                .draft
        assertEquals(listOf(chat.id, page.id, elsewhere.id), draft.tiles.map { it.id })
        assertEquals(renamed.content, draft.tiles.first().content)
    }

    @Test
    fun `tiles keep their order, and each says at once what is wrong with it`() {
        val large = file("holiday-film.mov", size = 500_000_001)
        val (draft, leftOut) = Draft().add(listOf(large, film, zip, chat))

        assertEquals(0, leftOut)
        assertEquals(listOf("holiday-film.mov", "film.mp4", "assets.zip", "chat"), draft.tiles.map { it.id })
        assertEquals(
            listOf(TileState.TooLarge, TileState.Waiting, TileState.NotAllowed, TileState.Ready()),
            draft.tiles.map { it.state },
        )
        assertEquals(draft.tiles + page, draft.add(page, film).draft.tiles)
    }

    @Test
    fun `100 fit in one message and the rest is counted`() {
        val (draft, leftOut) = Draft().add(List(112) { file("$it.txt") })
        assertEquals(12, leftOut)
        assertEquals(List(100) { "$it.txt" }, draft.tiles.map { it.id })
        assertEquals(Added(draft, 1), draft.add(page))
        assertEquals(Added(draft, 0), draft.add(draft.tiles.first()))
    }

    @Test
    fun `a tile that was taken away comes back to its old place`() {
        val draft = Draft().add(page, film, chat).draft
        val taken = checkNotNull(draft.find("film.mp4"))
        val without = draft.remove("film.mp4")

        assertEquals(listOf("page.png", "chat"), without.tiles.map { it.id })
        assertEquals(draft, without.putBack(taken))
        assertEquals(draft, draft.putBack(taken))
        assertEquals(listOf(film), Draft().putBack(taken).tiles)
        assertNull(without.find("film.mp4"))

        val full = without.add(List(98) { file("$it.txt") }).draft
        assertSame(full, full.putBack(taken))
    }

    @Test
    fun `others take the place of a tile as far as there is room`() {
        val pictures = List(3) { file("film-$it.jpg") }
        val draft = Draft().add(page, film, chat).draft.replace("film.mp4", pictures)
        assertEquals(
            listOf("page.png", "film-0.jpg", "film-1.jpg", "film-2.jpg", "chat"),
            draft.tiles.map { it.id },
        )
        assertSame(draft, draft.replace("film.mp4", pictures))

        val full = Draft().add(List(99) { file("$it.txt") } + film).draft
        assertEquals(
            full.tiles.dropLast(1) + pictures.first(),
            full.replace("film.mp4", pictures).tiles,
        )
    }

    @Test
    fun `a tile moves to another place`() {
        val draft = Draft().add(page, film, chat).draft

        fun order(index: Int) = draft.move("page.png", index).tiles.map { it.id }
        assertEquals(listOf("page.png", "film.mp4", "chat"), order(0))
        assertEquals(listOf("film.mp4", "page.png", "chat"), order(1))
        assertEquals(listOf("film.mp4", "chat", "page.png"), order(2))
        assertEquals(order(2), order(9))
        assertSame(draft, draft.move("gone", 0))
    }

    @Test
    fun `a faulty tile stays behind when the message goes`() {
        val words = Words("the working rows jump")
        val draft = Draft(words).add(zip, page).draft

        assertEquals(SendState.Ready, draft.sendState)
        val (message, rest) = draft.send()
        assertEquals(Draft(words, listOf(page)), message)
        assertEquals(listOf("assets.zip"), rest.tiles.map { it.id })
        assertEquals(SendState.Empty, rest.sendState)
        assertFalse(rest.isEmpty)
    }

    @Test
    fun `a failed upload blocks Send, and one under way makes it wait`() {
        assertEquals(SendState.Empty, Draft().sendState)
        assertEquals(SendState.Empty, Draft(Words(" \n ")).sendState)
        assertEquals(SendState.Ready, Draft(Words("look")).sendState)
        assertEquals(SendState.Ready, Draft().add(page).draft.sendState)

        val draft = Draft().add(page, film, zip).draft
        assertEquals(SendState.Waiting, draft.sendState)

        fun after(state: TileState) = draft.updated(mapOf("film.mp4" to state)).sendState
        assertEquals(SendState.Waiting, after(TileState.Uploading(5)))
        assertEquals(SendState.Blocked, after(TileState.Failed))
        assertEquals(SendState.Ready, after(TileState.NotFound))
        assertEquals(SendState.Ready, after(TileState.Ready("film")))
        assertEquals(SendState.Ready, draft.remove("film.mp4").sendState)
    }

    @Test
    fun `news of uploads change only their tiles`() {
        val draft = Draft().add(page, film).draft
        val states = mapOf("film.mp4" to TileState.Uploading(5), "gone" to TileState.Failed)
        assertEquals(listOf(page, film.copy(state = TileState.Uploading(5))), draft.updated(states).tiles)
        assertSame(draft, draft.updated(emptyMap()))
        assertSame(draft, draft.updated(mapOf("film.mp4" to TileState.Waiting)))
    }

    @Test
    fun `only a long pasted text becomes a tile`() {
        val time = LocalTime.of(9, 41, 7)
        assertNull(pastedTile("a".repeat(3_000), "paste", time))
        val tile = checkNotNull(pastedTile("a".repeat(3_001), "paste", time))
        assertEquals("Pasted text 09.41.07.txt", assertIs<TileContent.PastedText>(tile.content).name)
        assertTrue(tile in Draft().add(tile).draft.tiles)
    }

    private fun file(
        name: String,
        state: TileState = TileState.Waiting,
        size: Long = 10,
    ) = Tile(name, TileContent.File(name, "", size, "/files/$name"), state)
}
