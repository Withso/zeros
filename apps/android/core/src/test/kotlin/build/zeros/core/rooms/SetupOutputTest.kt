package build.zeros.core.rooms

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SetupOutputTest {
    private fun lines(log: String) = SetupOutput.of(log, isCut = false).lines

    private fun job(
        command: String?,
        log: String,
        isCut: Boolean = false,
    ) = setupJob(SetupRun.State.Failed, command, SetupOutput.of(log, isCut)).text

    @Test
    fun `only the last lines stay, without colors and empty ends`() {
        val log = (1..250).joinToString("\r\n") { "\u001B[31mline $it\u001B[0m" } + "\r\n\r\n"

        assertEquals(SetupOutput((51..250).map { "line $it" }, before = 50), SetupOutput.of(log, isCut = false))
        assertEquals(emptyList(), lines(""))
        assertEquals(emptyList(), lines("\r\n \r\n"))
        assertEquals(listOf("", "a"), lines("\na\n"))
    }

    @Test
    fun `a line that was written over is as it was in the end`() {
        assertEquals(listOf("Progress: 3 of 3", "done"), lines("Progress: 1 of 3\rProgress: 3 of 3\r\ndone"))
        assertEquals(listOf("a title"), lines("\u001B]0;pnpm\u0007a title"))
        assertEquals(listOf("red"), lines("\u001B[31mred\u001B(B\u001B[m"))
    }

    @Test
    fun `one endless line can't hold up the phone`() {
        assertEquals(2_001, lines("x".repeat(200_000)).single().length)
    }

    @Test
    fun `the job has the command and the last lines, as on the Mac`() {
        val text = job("pnpm install", (1..250).joinToString("\r\n") { "line $it" })

        assertTrue("Setup command:\n```\npnpm install\n```" in text)
        assertTrue("Last 200 lines of the setup log:\n```\nline 51\n" in text)
        assertTrue("line 250\n```" in text)
        assertFalse("line 50\n" in text)
    }

    @Test
    fun `a fence is longer than any inside, and a missing log is named`() {
        assertTrue("````\n```oops```\n````" in job("make", "```oops```"))
        assertTrue("log is no longer available" in job(null, ""))
        assertFalse("Setup command" in job(null, ""))
        assertTrue("(its end is missing)" in job("make", "one", isCut = true))
    }
}
