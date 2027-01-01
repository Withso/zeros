package build.zeros.core.rooms

import build.zeros.core.chat.Transcript
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.NOW
import build.zeros.core.rooms.RoomPhone.Companion.ago
import build.zeros.core.rooms.RoomPhone.Companion.phone
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** When the last line of a session is read, and that no list of sessions floods the server. */
class RoomLinesTest {
    private val RoomPhone.ranges get() = server.news().filter { it.startsWith("range") }

    @Test
    fun `old answers and cancelled work do not make a chat unread on restart`() =
        phone { phone ->
            fun turn(
                status: String,
                at: Long,
            ) {
                val payload =
                    buildJsonObject {
                        put("role", "user")
                        put("text", "Check the note")
                        putJsonObject("turnSummary") {
                            put("status", status)
                            put("endedAt", at)
                        }
                    }
                phone.server.write("note", "text", at - 100, payload)
            }

            fun restart(expected: RoomState) {
                phone.start()
                phone.wait(5.seconds)
                assertEquals(expected, phone.room("note").state)
            }
            turn("completed", NOW)
            restart(RoomState.Read)
            phone.server.say("note", "Another line")
            restart(RoomState.Read)
            turn("cancelled", NOW + 1000)
            restart(RoomState.Read)
            turn("completed", NOW + 2000)
            restart(RoomState.Done)
            phone.does { show("note") }
            phone.does { show("rows") }
            phone.wait(5.seconds)
            phone.server.say("note", "One more line")
            restart(RoomState.Read)
        }

    @Test
    fun `reads only the end of a session whose row is on screen, once`() =
        phone { phone ->
            repeat(300) { phone.server.say("note", "answer $it") }
            phone.start()
            phone.server.news()
            val row = phone.follow("note")
            assertEquals(emptyList(), phone.ranges)
            phone.wait(300.milliseconds)
            assertEquals("answer 299", phone.room("note").line)
            assertEquals(listOf("range note 280"), phone.ranges)
            row.cancel()
            phone.follow("note")
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.ranges.filter { "note" in it })
        }

    @Test
    fun `follows a session that goes on, without a request for each message`() =
        phone { phone ->
            phone.server.say("rows", "first")
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.follow("rows")
            phone.wait(10.seconds)
            phone.server.news()
            repeat(60) {
                phone.server.say("rows", "answer $it")
                phone.notice("rows")
                phone.wait(500.milliseconds)
            }
            assertTrue(phone.ranges.size in 5..11)
            phone.wait(5.seconds)
            assertEquals("answer 59", phone.room("rows").line)
        }

    @Test
    fun `a row that only passes by costs nothing`() =
        phone { phone ->
            phone.server.say("note", "first")
            phone.start()
            phone.server.news()
            val row = phone.follow("note")
            phone.wait(100.milliseconds)
            row.cancel()
            phone.wait(200.milliseconds)
            assertEquals(emptyList(), phone.ranges)
        }

    @Test
    fun `reads no lines behind another app, and goes on when the workspace is on screen again`() =
        phone({ repeat(12) { add("chat-$it", "Chat $it").also { _ -> say("chat-$it", "line $it") } } }) { phone ->
            phone.start()
            phone.server.takes = 1.seconds
            phone.wait(3.seconds)
            phone.does { leave() }
            phone.server.news()
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.ranges)
            phone.does { appear() }
            phone.wait(1.minutes)
            assertEquals("line 11", phone.room("chat-11").line)
        }

    @Test
    fun `asks for a few at a time`() =
        phone({ repeat(12) { add("chat-$it", "Chat $it").also { _ -> say("chat-$it", "line $it") } } }) { phone ->
            phone.start()
            phone.server.news()
            phone.server.takes = 1.seconds
            repeat(12) { phone.follow("chat-$it") }
            phone.wait(10.seconds)
            assertEquals(3, phone.server.atOnce["range"])
            assertEquals(12, phone.ranges.toSet().size)
            assertTrue(
                phone.state.open
                    .orEmpty()
                    .all { it.line != null },
            )
        }

    @Test
    fun `finds the end when more came than the list said`() =
        phone { phone ->
            phone.server.say("note", "first")
            phone.start()
            repeat(200) { phone.server.say("note", "answer $it") }
            phone.server.news()
            phone.follow("note")
            phone.wait(1.seconds)
            assertEquals("answer 199", phone.room("note").line)
            assertEquals(listOf("range note 0", "range note 181"), phone.ranges.filter { "note" in it })
        }

    @Test
    fun `tries again later when the server can't be reached`() =
        phone { phone ->
            phone.server.say("rows", "first")
            phone.start()
            phone.follow("rows")
            phone.server.refusals += Triple("range", 503, "history_unavailable")
            phone.server.refusals += Triple("range", 503, "history_unavailable")
            phone.wait(1.seconds)
            assertNull(phone.room("rows").line)
            phone.wait(20.seconds)
            assertEquals("first", phone.room("rows").line)
        }

    @Test
    fun `an opened session needs no request, and nothing older replaces its line`() =
        phone { phone ->
            phone.server.say("rows", "first")
            phone.server.say("rows", "second")
            val messages =
                phone.server
                    .chat("rows")
                    .messages
                    .toList()
            phone.start()
            phone.does { know("rows", Transcript(2, 2, messages, null, null)) }
            phone.does { know("rows", Transcript(1, 1, messages.take(1), null, null)) }
            phone.follow("rows")
            phone.wait(20.seconds)
            assertEquals("second", phone.room("rows").line)
            assertEquals(emptyList(), phone.ranges.filter { "rows" in it })
        }

    @Test
    fun `the session on screen gets a moment to bring its messages itself`() =
        phone { phone ->
            phone.server.say("rows", "first")
            phone.start()
            phone.follow("rows")
            phone.wait(1.seconds)
            assertEquals(emptyList(), phone.ranges.filter { "rows" in it })
            phone.wait(1.seconds)
            assertEquals("first", phone.room("rows").line)
        }

    @Test
    fun `the time of the last message puts the sessions in order, also of those that nobody sees`() =
        phone({
            repeat(20) { add("chat-$it", "Chat $it", ago((it + 1).days)) }
            say("chat-19", "Written just now", ago(1.minutes))
            say("chat-5", "Written today", ago(3.hours))
        }) { phone ->
            phone.start()
            phone.wait(10.seconds)
            assertEquals(listOf("chat-19", "chat-5", "chat-0"), phone.open?.take(3))
            assertEquals(ago(1.minutes), phone.room("chat-19").at?.toEpochMilli())
        }

    @Test
    fun `the last prompt is not a reason to ask for input`() =
        phone { phone ->
            phone.server.say("note", "Find a solution", role = "user")
            phone.start()
            phone.hear("note" to LiveState.Waiting)
            phone.wait(5.seconds)
            assertNull(phone.room("note").line)
            phone.hear()
            assertEquals("Find a solution", phone.room("note").line)
        }

    @Test
    fun `one that waits for the person has its question and its time without a row`() =
        phone { phone ->
            phone.server.say("note", "Which size first?", at = RoomPhone.ago(1.minutes))
            phone.start()
            phone.hear("note" to LiveState.Waiting)
            phone.wait(5.seconds)
            assertEquals("Which size first?", phone.room("note").line)
            assertEquals("note", phone.open?.first())
        }

    @Test
    fun `reads those that nobody sees one after the other, and none at work`() =
        phone({
            repeat(60) {
                add("chat-$it", "Chat $it", ago((it + 1).days)).also { _ ->
                    say("chat-$it", "line", NOW)
                }
            }
        }) { phone ->
            phone.agents.value = mapOf("chat-0" to LiveState.Working)
            phone.start()
            phone.server.takes = 100.milliseconds
            phone.wait(20.seconds)
            assertEquals(1, phone.server.atOnce["range"])
            val ranges = phone.ranges
            assertTrue("range chat-0 0" !in ranges)
            assertEquals(40, ranges.size)
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.ranges)
        }

    @Test
    fun `what isn't finished shows only while the agent works`() =
        phone { phone ->
            phone.server.say("rows", "I run the tests.")
            val tool =
                JsonObject(
                    mapOf(
                        "title" to JsonPrimitive("Running the iOS tests"),
                        "toolKind" to JsonPrimitive("execute"),
                        "status" to JsonPrimitive("in_progress"),
                    ),
                )
            phone.server.write("rows", "tool", NOW, tool)
            phone.start()
            phone.hear("rows" to LiveState.Working)
            phone.follow("rows")
            phone.wait(5.seconds)
            assertEquals("Running the iOS tests", phone.room("rows").line)
            phone.hear()
            assertEquals("I run the tests.", phone.room("rows").line)
        }

    @Test
    fun `thoughts don't take the last line away`() =
        phone { phone ->
            phone.server.say("rows", "Looking into it.")
            phone.start()
            phone.follow("rows")
            phone.wait(5.seconds)
            repeat(30) { phone.server.say("rows", "hm", role = "thought") }
            phone.notice("rows")
            phone.wait(5.seconds)
            assertEquals("Looking into it.", phone.room("rows").line)
        }
}
