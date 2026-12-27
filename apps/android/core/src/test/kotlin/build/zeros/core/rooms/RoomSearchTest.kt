package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.rooms.RoomPhone.Companion.ADDRESS
import build.zeros.core.rooms.RoomPhone.Companion.phone
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** Finding sessions by name and by what was written in them. */
@OptIn(ExperimentalCoroutinesApi::class)
class RoomSearchTest {
    private fun search(test: suspend TestScope.(RoomPhone, RoomSearch) -> Unit) =
        phone { phone ->
            phone.start()
            phone.wait(20.seconds)
            phone.server.news()
            val client = CloudClient("https://api.example.com", phone.server::send)
            val search = RoomSearch(client, ADDRESS, phone.rooms.state, backgroundScope)
            runCurrent()
            test(phone, search)
        }

    private fun hit(
        chat: String,
        message: String,
        text: String,
        at: Long,
        field: String = "text",
    ) = """{"chatId":"$chat","msgId":"$message","createdAt":$at,"payload":${JsonPrimitive("{\"$field\":\"$text\"}")}}"""

    private fun RoomSearch.type(
        phone: RoomPhone,
        words: String,
    ) {
        ask(words)
        phone.wait(0.seconds)
    }

    @Test
    fun `finds names at once, open and closed, in any order and without accents`() =
        search { phone, search ->
            search.type(phone, "ROWS wörk")
            assertEquals(
                listOf("rows"),
                search.state.value.rooms
                    .map { it.id },
            )
            search.type(phone, " wh")
            assertEquals(
                listOf("loader"),
                search.state.value.rooms
                    .map { it.id },
            )
            assertEquals("wh", search.state.value.words)
            search.type(phone, "")
            assertTrue(search.state.value.isEmpty)
            phone.wait(1.seconds)
            assertEquals(emptyList(), phone.server.news())
        }

    @Test
    fun `counts the space between the words as one`() =
        search { phone, search ->
            val typed = "\tpuzzle  \n moves\n"
            assertEquals("puzzle moves", RoomSearch.words(typed))
            search.type(phone, typed)
            phone.wait(1.seconds)
            assertEquals(listOf("search puzzle moves"), phone.server.news())
            assertEquals("puzzle moves", search.state.value.words)
            assertEquals("", RoomSearch.words("  \n"))
            assertEquals(1_000, RoomSearch.words("a".repeat(300_000)).length)
        }

    @Test
    fun `searches the messages once the person stops typing`() =
        search { phone, search ->
            phone.server.hits =
                """{"hits":[
                ${hit("note", "1", "older line", 10)},
                ${hit("film", "2", "Reading the puzzle", 20, field = "title")},
                ${hit("note", "3", "First\\nthe Puzzle moves", 30)},
                ${hit("elsewhere", "4", "a puzzle", 40)}
                ]}"""
            for (words in listOf("puz", "puzz", "puzzl", "puzzle")) {
                search.type(phone, words)
                phone.wait(200.milliseconds)
            }
            assertTrue(search.state.value.isSearching)
            assertEquals(emptyList(), phone.server.news())
            phone.wait(100.milliseconds)
            assertEquals(listOf("search puzzle"), phone.server.news())
            assertFalse(search.state.value.isSearching)
            val hits = search.state.value.hits
            assertEquals(
                listOf("note" to "the Puzzle moves", "film" to "Reading the puzzle"),
                hits.map {
                    it.room.id to
                        it.line
                },
            )
            assertEquals("3", hits.first().messageId)
        }

    @Test
    fun `private matches do not hide an older visible result in the same chat`() =
        search { phone, search ->
            val payload =
                buildJsonObject {
                    put("role", "user")
                    put("text", "<context_handoff from=\"one\">\npuzzle\n</context_handoff>\n\nUser message:\nVisible")
                }
            val row = """{"chatId":"note","msgId":"2","createdAt":20,"payload":${JsonPrimitive(payload.toString())}}"""
            phone.server.hits = """{"hits":[$row,${hit("note", "1", "puzzle", 10)}]}"""
            search.type(phone, "puzzle")
            phone.wait(1.seconds)
            assertEquals(
                "1",
                search.state.value.hits
                    .single()
                    .messageId,
            )
            phone.server.hits = """{"hits":[$row]}"""
            search.type(phone, "visible")
            phone.wait(1.seconds)
            assertEquals(
                "Visible",
                search.state.value.hits
                    .single()
                    .line,
            )
        }

    @Test
    fun `drops a late answer for earlier words`() =
        search { phone, search ->
            val hold = CompletableDeferred<Unit>()
            phone.server.holds["search"] = hold
            phone.server.hits = """{"hits":[${hit("note", "1", "old", 10)}]}"""
            search.type(phone, "old")
            phone.wait(1.seconds)
            phone.server.hits = """{"hits":[${hit("rows", "2", "new", 20)}]}"""
            search.type(phone, "new")
            phone.wait(1.seconds)
            hold.complete(Unit)
            phone.wait(1.seconds)
            assertEquals(
                listOf("new"),
                search.state.value.hits
                    .map { it.line },
            )
        }

    @Test
    fun `says why the messages couldn't be searched, and asks again`() =
        search { phone, search ->
            phone.server.refusals += Triple("search", 413, "SEARCH_LIMIT")
            search.type(phone, "rows")
            phone.wait(1.seconds)
            assertTrue(search.state.value.isTooLarge)
            assertEquals(1, search.state.value.rooms.size)
            search.again()
            phone.wait(1.seconds)
            assertEquals(null, search.state.value.failure)
            assertEquals(2, phone.server.news().size)
        }

    @Test
    fun `shows a changed name in what was found`() =
        search { phone, search ->
            search.type(phone, "rows")
            phone.does { rename("rows", "Columns") }
            phone.wait(0.seconds)
            assertEquals(emptyList(), search.state.value.rooms)
        }

    @Test
    fun `cuts the line around the first word`() {
        assertEquals("the Café is open", matchingLine("nothing\n  the **Café** is open ", "cafe open"))
        assertEquals("first line", matchingLine("first line\nsecond", "missing"))
        assertEquals("", matchingLine("", "word"))
        val far = matchingLine("a".repeat(60) + " word " + "b".repeat(200), "word")
        assertTrue(far.startsWith("…aaa") && far.endsWith("b…"), far)
        assertEquals(31, far.indexOf("word"))
        assertEquals(122, far.length)
        // One word may not be longer than a line, as Android can't show a huge one.
        assertEquals(121, matchingLine("a,b;".repeat(50_000), "missing").length)
    }
}
