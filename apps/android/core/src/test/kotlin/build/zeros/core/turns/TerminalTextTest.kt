package build.zeros.core.turns

import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class TerminalTextTest {
    @Test
    fun `colors, links and titles of the window are taken out`() {
        assertEquals("✓ 39 passed", terminalText("\u001B[32m✓\u001B[0m 39 \u001B[1;38;5;12mpassed\u001B[m"))
        assertEquals("docs here", terminalText("\u001B]8;;https://example.com\u0007docs\u001B]8;;\u0007 here"))
        assertEquals("ready", terminalText("\u001B]0;vite\u001B\\ready\u001B(B"))
    }

    @Test
    fun `a line that was written over counts once`() {
        assertEquals("100%\ndone", terminalText("10%\r55%\r100%\ndone"))
        assertEquals("Done", terminalText("Downloading 90%\r\u001B[KDone"))
        assertEquals("Done", terminalText("Downloading 90%\u001B[2K\rDone"))
        assertEquals("Done", terminalText("Downloading 90%\u001B[1G\u001B[0KDone"))
        assertEquals("ok", terminalText("oh\bk"))
        // Only as many letters as came later are new.
        assertEquals("abXY", terminalText("abcd\rab\u001B[3GXY"))
    }

    @Test
    fun `lines from Windows and tabs stay whole`() {
        assertEquals("a\nb\n\tc", terminalText("a\r\nb\r\n\tc\r\n"))
    }

    @Test
    fun `a sign that never ends takes nothing with it`() {
        assertEquals("a", terminalText("a\u001B"))
        assertEquals("a", terminalText("a\u001B[31"))
        assertEquals("a", terminalText("a\u001B]0;title"))
    }

    @Test
    fun `the end of a very long output stays, and it says that more came before`() {
        val printed = (1..100_000).joinToString("\n") { "line $it" }

        val text = terminalText(printed)

        assertTrue(text.length <= 200_002)
        assertTrue(text.startsWith("…\nline "))
        assertTrue(text.endsWith("line 99999\nline 100000"))
        assertEquals("line", text.lines()[1].substringBefore(' '))
    }

    @Test
    fun `one endless line is cut between two signs`() {
        val text = terminalText("🙂".repeat(300_000))

        assertEquals("…\n", text.take(2))
        assertTrue(text.drop(2).codePoints().allMatch { it == "🙂".codePointAt(0) })
    }

    @Test
    fun `words are cut between two signs too`() {
        assertEquals("ab", "ab".cutTo(2))
        assertEquals("ab…", "abc".cutTo(2))
        assertEquals("a…", "a🙂b".cutTo(2))
    }

    @Test
    fun `an answer of a tool has no colors either`() {
        val answer = Json.parseToJsonElement("""{"log":"\u001b[31mred\u001b[0m\nnext"}""")
        assertEquals("{\n  \"log\": \"red\\nnext\"\n}", readableJson(answer))
    }
}
