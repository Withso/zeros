package build.zeros.core.composer

import build.zeros.core.WireJson
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PlanLimitsTest {
    @Test
    fun `both limits of a plan are read`() {
        val limits =
            read(
                """
                {"provider":"claude","plan":"max","fetchedAt":1,"windows":[
                  {"id":"five-hour","usedPercent":78,"resetsAt":1767276000000},
                  {"id":"weekly","usedPercent":31.4}
                ]}
                """,
            )

        assertEquals(
            PlanLimits(
                "Claude Max",
                listOf(
                    PlanLimits.Limit(PlanLimits.Kind.FiveHours, 0.78f, Instant.parse("2026-01-01T14:00:00Z")),
                    PlanLimits.Limit(PlanLimits.Kind.Week, 0.314f, null),
                ),
            ),
            limits,
        )
    }

    @Test
    fun `a plan is named once`() {
        assertEquals("ChatGPT Pro", name("codex", "\"chatgpt_pro\""))
        assertEquals("ChatGPT Business Plus", name("codex", "\"business plus\""))
        assertEquals("Cursor", name("cursor", "null"))
    }

    @Test
    fun `what is unknown is left out`() {
        val limits =
            read(
                """
                {"provider":"cursor","windows":[
                  {"id":"cursor","usedPercent":140},
                  {"id":"third-party","usedPercent":-3},
                  {"id":"daily","usedPercent":3},
                  {"id":"weekly"}
                ]}
                """,
            )

        assertEquals(listOf(1f, 0f), limits?.limits?.map { it.used })
        assertEquals(
            listOf(PlanLimits.Kind.CursorModels, PlanLimits.Kind.OtherModels),
            limits?.limits?.map { it.kind },
        )
    }

    @Test
    fun `without anything to show there is no plan`() {
        assertNull(read("""{"provider":"claude","plan":"max","windows":[]}"""))
        assertNull(read("""{"provider":"another","windows":[{"id":"weekly","usedPercent":3}]}"""))
        assertNull(read("""{"provider":"claude","windows":"none"}"""))
        assertNull(read("null"))
    }

    private fun name(
        agent: String,
        plan: String,
    ) = read("""{"provider":"$agent","plan":$plan,"windows":[{"id":"weekly","usedPercent":3}]}""")?.plan

    private fun read(answer: String) = planLimits(WireJson.parseToJsonElement(answer))
}
