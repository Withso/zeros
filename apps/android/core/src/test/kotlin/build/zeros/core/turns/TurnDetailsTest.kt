package build.zeros.core.turns

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TurnDetailsTest {
    private val usage = Entry.Usage(1, null, input = 1000, output = 50, cacheRead = 800, cacheWrite = 100, cost = 0.25)

    private fun details(
        agent: String? = "claude",
        usage: Entry.Usage? = this.usage,
        startedAt: Long? = 1_000,
        endedAt: Long? = 61_000,
        effort: String? = "high",
    ) = Entry
        .Summary(startedAt, endedAt, "completed", null, agent, "claude-opus-5-6[1m]", effort, usage)
        .details(begunAt = 500)

    @Test
    fun `the small print says how long, with what and how much`() {
        assertEquals(
            Details(61_000, 60_000, "Opus 5.6", "High", 1000, 800, 50, 0.25, isCostEstimated = true),
            details(),
        )
        assertEquals(60_500, details(startedAt = null)?.workedFor, "from the message that began the turn")
        assertNull(details(endedAt = null))
        assertEquals(0, details(endedAt = 10)?.workedFor, "a clock that went back")
    }

    @Test
    fun `older records left what came from memory out of the input, but not those of Codex`() {
        val old = usage.copy(accountingVersion = null)
        assertEquals(1900, details(usage = old)?.read)
        assertEquals(1000, details("codex", old)?.read)
        assertEquals(1000, details(usage = old.copy(cacheRead = -1, cacheWrite = null))?.read)
    }

    @Test
    fun `a price shows only where it is right`() {
        assertNull(details(usage = usage.copy(accountingVersion = null))?.cost)
        assertNull(details("codex")?.cost)
        assertNull(details(usage = usage.copy(cost = Double.NaN))?.cost)
        val codex = assertNotNull(details("codex", usage.copy(costKind = "estimated")))
        assertEquals(0.25, codex.cost)
        assertTrue(codex.isCostEstimated)
        assertFalse(assertNotNull(details("cursor")).isCostEstimated)
        assertFalse(assertNotNull(details(usage = usage.copy(cost = null))).isCostEstimated)
    }

    @Test
    fun `what the server didn't say stays unknown`() {
        val details = assertNotNull(details(usage = null, effort = null))
        assertEquals(
            listOf(null, null, null, null),
            listOf(details.read, details.written, details.cost, details.effort),
        )
        assertNull(details(usage = usage.copy(input = null))?.read)
    }

    @Test
    fun `models have the names that people know`() {
        val names =
            mapOf(
                "claude-opus-5-6[1m]" to "Opus 5.6",
                "claude-sonnet-5" to "Sonnet 5",
                "claude-haiku-4-5-20251001" to "Haiku 4.5",
                "claude-3-5-sonnet-20241022" to "Sonnet 3.5",
                "opus" to "Opus",
                "gpt-6.2-sol" to "GPT-6.2 Sol",
                "gpt-6-astra" to "GPT-6 Astra",
                "gpt-daybreak-blue-latest" to "Daybreak Blue",
                "default" to "Auto",
                "grok-4.7" to "Grok 4.7",
                "composer-2.5" to "Composer 2.5",
                "gemini-4-argon" to "Gemini 4 Argon",
                "muse-wonder" to "Muse Wonder",
            )
        assertEquals(names, names.mapValues { Names.model(it.key) })
        for (id in listOf("o4-mini", "vendor/some-model:free", "My Model", "claude", "gpt-", "")) {
            assertEquals(if (id == "claude") "Claude" else id, Names.model(id))
        }
    }

    @Test
    fun `efforts are words`() {
        assertEquals("Extra High", Names.effort("xhigh", "claude"))
        assertEquals("Ultracode", Names.effort("ultracode", "claude"))
        assertEquals("Ultra", Names.effort("ultracode", "codex"))
        assertEquals("Max", Names.effort("max", null))
    }
}
