package build.zeros.core.pulls

import build.zeros.core.pulls.CheckLogLine.Tone
import kotlin.test.Test
import kotlin.test.assertEquals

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
        val lines = checkLogLines((1..1000).joinToString("\n"))
        assertEquals("701", lines.first().text)
        assertEquals("1000", lines.last().text)
        assertEquals(emptyList(), checkLogLines("\n \n"))
    }

    @Test
    fun `a line that is as long as a whole file loses its end`() {
        val whole = "x".repeat(2_000)
        val lines = checkLogLines("$whole\n##[error]${"y".repeat(250_000)}\n${"x".repeat(1_999)}😀")
        assertEquals(CheckLogLine(whole), lines[0])
        assertEquals(CheckLogLine("Error: ${"y".repeat(1_993)}…", Tone.Error), lines[1])
        assertEquals(CheckLogLine("${"x".repeat(1_999)}…"), lines[2], "no half of an emoji")
    }
}
