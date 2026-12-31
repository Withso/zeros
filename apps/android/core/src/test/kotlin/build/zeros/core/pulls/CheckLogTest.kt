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
