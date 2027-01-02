package build.zeros.core.pulls

import build.zeros.core.pulls.CheckLogLine.Tone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class CheckLogTest {
    @Test
    fun plainErrorLinesRetainTheirTextAndGainTheErrorTone() {
        val output = "Source.kt:12: error: type mismatch"
        assertEquals(listOf(CheckLogLine(output, Tone.Error)), checkLogLines(output))
        assertEquals(Tone.Error, checkLogLines("   error: bad value").single().tone)
        assertEquals(Tone.Error, checkLogLines("Process completed with exit code 1.").single().tone)
        assertEquals(Tone.Plain, checkLogLines("Process completed with exit code 0.").single().tone)
    }

    @Test
    fun `a log reads without its times, colors and marks`() {
        val raw =
            """
            |##[group]Run pnpm test
            |[command]/usr/bin/git version
            |2026-12-26T10:00:00.1234567Z ${'\u001B'}[31mfailed${'\u001B'}[0m 2 tests
            |2026-12-26T10:00:01Z ##[error]Process completed with exit code 1.
            |##[endgroup]
            |##[warning]Old Node
            |a 2026-12-26T10:00:00Z stays
            |
            |
            """.trimMargin()
        assertEquals(
            listOf(
                CheckLogLine("Run pnpm test"),
                CheckLogLine("$ /usr/bin/git version"),
                CheckLogLine("failed 2 tests", Tone.Error),
                CheckLogLine("Error: Process completed with exit code 1.", Tone.Error),
                CheckLogLine("Warning: Old Node", Tone.Warning),
                CheckLogLine("a 2026-12-26T10:00:00Z stays"),
            ),
            checkLogLines("\uFEFF" + raw.replace("\n", "\r\n")),
        )
    }

    @Test
    fun `marks for programs and every code of a terminal stay away`() {
        val raw =
            listOf(
                "##[start-action display=Set up Node;id=node]",
                "2026-12-26T10:00:00Z ##[add-matcher]/home/runner/work/_actions/tsc.json",
                "##[remove-matcher owner=tsc]",
                "\u001B[36;1m##[group]Run tests\u001B[0m",
                "\u001B[38:2::255:0:0mred\u001B(B\u001B[m and \u001B]8;;https://example.com\u0007a link\u001B]8;;\u0007",
                "10%\r55%\r100%",
                "##[link](https://example.com)",
                "##[end-action id=node;outcome=success]",
            ).joinToString("\n")
        assertEquals(
            listOf("Run tests", "red and a link", "100%", "##[link](https://example.com)"),
            checkLogLines(raw).map { it.text },
        )
    }

    @Test
    fun `only the last lines of a long one are shown`() {
        val output = checkLog((1..5000).joinToString("\n"), truncated = false)
        val lines = output.lines
        assertTrue(output.truncated)
        assertEquals(4096, lines.size)
        assertEquals("905", lines.first().text)
        assertEquals("5000", lines.last().text)
        assertEquals(emptyList(), checkLogLines("\n \n"))
    }

    @Test
    fun anOrdinaryLogKeepsEveryLine() {
        val expected = (1..1000).map { "step $it" }
        val output = checkLog(expected.joinToString("\n"), truncated = false)
        assertFalse(output.truncated)
        assertEquals(expected, output.lines.map { it.text })
    }

    private fun checkLogLines(raw: String) = checkLog(raw, truncated = false).lines

    @Test
    fun `a line that is as long as a whole file loses its end`() {
        val whole = "x".repeat(2_000)
        val raw = "$whole\n##[error]${"y".repeat(250_000)}\n${"x".repeat(1_999)}😀"
        val output = checkLog(raw, truncated = false)
        assertTrue(output.truncated)
        val lines = output.lines
        assertEquals(CheckLogLine(whole), lines[0])
        assertEquals(CheckLogLine("Error: ${"y".repeat(1_993)}…", Tone.Error), lines[1])
        assertEquals(CheckLogLine("${"x".repeat(1_999)}…"), lines[2], "no half of an emoji")
    }
}
