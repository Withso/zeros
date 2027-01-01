package build.zeros.core.rooms

import build.zeros.core.Fixtures
import build.zeros.core.WireJson
import build.zeros.core.chat.HistoryReply
import build.zeros.core.chat.Message
import build.zeros.core.chat.MessagePage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a list shows of the last messages. */
class RoomLineTest {
    private fun line(vararg messages: Pair<String, String>): RoomLine =
        RoomLine.of(7, messages.mapIndexed { at, (kind, payload) -> Message(at, "$at", kind, payload, 100L + at) })

    private fun said(
        text: String,
        role: String = "agent",
    ) = "text" to """{"role":"$role","text":${WireJson.encodeToString(text)}}"""

    @Test
    fun `is the newest thing a person or an agent said`() {
        val line = line(said("Hi", "user"), said("Hello"), said("Which size first?"))
        assertEquals("Which size first?", line.settled)
        assertEquals("Which size first?", line.live)
        assertEquals(102L, line.at)
        assertEquals("Thanks", line(said("Hello", "assistant"), said("Thanks", "user")).settled)
    }

    @Test
    fun `reads the recorded history of the server`() {
        val page = Fixtures.read<HistoryReply<MessagePage>>("history-messages-range-response").result
        assertEquals(
            RoomLine(7, "Thanks", "Thanks", 1_790_000_000_002, isPrompt = true),
            RoomLine.of(page.revision, page.rows),
        )
    }

    @Test
    fun `leaves out what isn't for the person`() {
        val line =
            line(
                said("The answer"),
                said("hm", "thought"),
                "thinking" to """{"text":"hm"}""",
                "text" to """{"role":"agent","text":"taken back","retracted":true}""",
                "text" to """{"role":"user","text":"later","queued":true}""",
                "text" to """{"role":"agent","text":"of a helper","parentToolId":"1"}""",
                "tool" to """{"title":"Quiet","status":"completed","display":"quiet"}""",
                "tool" to """{"title":"Leave plan mode","status":"completed","toolKind":"switch_mode"}""",
                "error_notice" to """{"message":"Something with a token in it"}""",
                "newer" to """{"text":"unknown"}""",
                said("  "),
            )
        assertEquals("The answer", line.settled)
        assertEquals("The answer", line.live)
        assertEquals(100L, line.at)
    }

    @Test
    fun `says what a tool does while it runs, and forgets it when the turn was cut off`() {
        val input = """{"description":"Run the tests"}"""
        val tool = """{"title":"Running shell command","toolKind":"execute","status":"%s","rawInput":$input}"""
        val running = line(said("Now the tests"), "tool" to tool.format("in_progress"))
        assertEquals("Run the tests", running.live)
        assertEquals("Now the tests", running.settled)
        assertEquals("Run the tests", line("tool" to tool.format("completed")).settled)
    }

    @Test
    fun `a call without a real name yet waits for it`() {
        val line = line(said("Before"), "tool" to """{"title":"Bash","toolKind":"execute","status":"pending"}""")
        assertEquals("Before", line.live)
        assertEquals("Bash", line("tool" to """{"title":"Bash","status":"completed"}""").live)
    }

    @Test
    fun `a waiting plan shows what to review instead of the original request`() {
        val input = """{"plan":"# Update the tests\nCover the new button."}"""
        val tool = """{"title":"ExitPlanMode","toolKind":"switch_mode","status":"%s","rawInput":$input}"""
        val request = said("Make a plan", "user")
        val pending = line(request, "tool" to tool.format("pending"))
        assertEquals("Update the tests", pending.live)
        assertEquals("Make a plan", pending.settled)
        assertEquals("Make a plan", line(request, "tool" to tool.format("completed")).live)
    }

    @Test
    fun `shows the question that waits`() {
        val input = """{"questions":[{"question":"Which size first?"}]}"""
        val old = """{"title":"AskUserQuestion","toolKind":"question","status":"in_progress","rawInput":$input}"""
        assertEquals("Which size first?", line(said("One thing"), "tool" to old).live)
        assertEquals("Which one?", line("question" to """{"questions":[{"prompt":"Which one?"}]}""").live)
    }

    @Test
    fun `takes the name that some servers give their calls`() {
        val input = """{"server":"%s","arguments":{"title":"Open the page"}}"""
        val call = """{"title":"node_repl.js","toolKind":"mcp","status":"completed","rawInput":$input}"""
        assertEquals("Open the page", line("tool" to call.format("node_repl")).settled)
        assertEquals("node_repl.js", line("tool" to call.format("other")).settled)
    }

    @Test
    fun `can't be broken by what it doesn't understand`() {
        val line =
            line(
                said("Fine"),
                "text" to "not json",
                "text" to "[1]",
                "text" to """{"role":["agent"],"text":{"a":1}}""",
                "tool" to """{"title":7,"rawInput":[],"status":null}""",
                "question" to """{"questions":"none"}""",
            )
        assertEquals("7", line.live)
        assertEquals(RoomLine(7, at = null), RoomLine.of(7, emptyList()))
        assertEquals(100L, line(said("hm", "thought")).at)
        assertNull(line(said("hm", "thought")).live)
    }

    @Test
    fun `is one plain line`() {
        assertEquals("Done. The curve has four numbers.", oneLine("## Done.\n\nThe **curve** has `four` numbers.\n"))
        assertEquals("one two", oneLine("- one\n* two\n```\n```"))
        assertEquals("See the notes and a_b * c", oneLine("> See [the notes](https://example.com/a) and a_b * c"))
        val long = oneLine("word ".repeat(100))
        assertTrue(long.length <= 200 && long.endsWith("…"))
        assertEquals(200, oneLine("a,b;".repeat(50_000)).length)
        assertFalse(oneLine("😀".repeat(150)).dropLast(1).last().isHighSurrogate())
    }
}
