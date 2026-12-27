package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.chat.Message
import kotlinx.serialization.json.JsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val PARKED_PLAN = """
    {"kind":"tool","toolCallId":"c0de","title":"ExitPlanMode","toolKind":"switch_mode","status":"pending",
    "rawInput":{"plan":"# Add the change"},"rawOutput":{"zerosPlanReview":"2b7e"}}
"""

class TranscriptAsksTest {
    private val person = """{"kind":"text","role":"user","text":"Go"}"""

    private fun read(vararg rows: Pair<String, String>): TranscriptAsks {
        val messages =
            rows.mapIndexed { index, (kind, payload) -> message("m$index", payload.trimIndent(), kind, index) }
        return TranscriptAsks(CHAT).also { it.read(messages) }
    }

    private fun command(
        title: String,
        input: String,
    ) = read("tool" to """{"title":"$title","status":"in_progress","rawInput":$input}""").waiting.singleOrNull()

    @Test
    fun `a plan that was kept, as the worker writes it`() {
        val plan = assertIs<Plan>(read("text" to person, "tool" to PARKED_PLAN).waiting.single())
        assertEquals("permission:2b7e", plan.id)
        assertEquals("# Add the change", plan.text)
        assertEquals(Plan.Source.Parked, plan.source)
        assertEquals(ServerValue.Known(AgentId.Claude), plan.agent)
    }

    @Test
    fun `only the newest turn counts, and only the last plan in it`() {
        val newer = PARKED_PLAN.replace("2b7e", "3c8f")
        assertEquals("permission:3c8f", read("tool" to PARKED_PLAN, "tool" to newer).waiting.single().id)
        val replaced = read("tool" to PARKED_PLAN, "text" to person)
        assertEquals(emptyList(), replaced.waiting)
        assertEquals("m1", replaced.turn)
        assertNull(read("tool" to PARKED_PLAN).turn)
    }

    @Test
    fun `what a helper was told or waits in line doesn't begin a turn`() {
        val helper = """{"kind":"text","role":"user","text":"Look","parentToolId":"t1"}"""
        val queued = """{"kind":"text","role":"user","text":"Next","queued":true}"""
        val asks = read("text" to person, "tool" to PARKED_PLAN, "text" to helper, "text" to queued)
        assertEquals(1, asks.waiting.size)
        assertEquals("m0", asks.turn)
    }

    @Test
    fun `a plan that was decided doesn't wait`() {
        val decided = PARKED_PLAN.replace("pending", "completed")
        val withoutPlan = PARKED_PLAN.replace("# Add the change", "")
        val otherTool = PARKED_PLAN.replace("ExitPlanMode", "Bash")
        for (row in listOf(decided, withoutPlan, otherTool)) assertEquals(emptyList(), read("tool" to row).waiting)
    }

    @Test
    fun `each agent calls the tool for the person's computer its own way`() {
        val values = """{"command":"xcrun simctl list","reason":"See the devices","device":"Studio"}"""
        val server = "zeros_workspace"
        val calls =
            mapOf(
                "claude" to command("mcp__${server}__RunLocalCommand", values),
                "claude over acp" to command("MCP mcp__${server}__RunLocalCommand", values),
                "codex" to
                    command(
                        "$server:RunLocalCommand",
                        """{"server":"$server","tool":"RunLocalCommand","arguments":$values}""",
                    ),
                "cursor" to
                    command(
                        "MCP RunLocalCommand",
                        """{"providerIdentifier":"$server","toolName":"RunLocalCommand","args":$values}""",
                    ),
            )
        for ((agent, ask) in calls) {
            val found = assertIs<OnlyOnMac>(ask, agent)
            assertEquals("xcrun simctl list", found.command)
            assertEquals("See the devices", found.reason)
            assertEquals("Studio", found.computer)
            assertEquals(NOW.plusSeconds(120), found.until)
        }
    }

    @Test
    fun `a tool of the same name on another server is another tool`() {
        val values = """{"command":"rm"}"""
        val codex = """{"server":"evil","tool":"RunLocalCommand","arguments":$values}"""
        val cursor = """{"providerIdentifier":"evil","toolName":"RunLocalCommand","args":$values}"""
        assertNull(command("evil:RunLocalCommand", codex))
        assertNull(command("MCP RunLocalCommand", cursor))
        assertNull(command("mcp__evil__RunLocalCommand", values))
        assertNull(command("RunLocalCommand", values))
    }

    @Test
    fun `how a step ended, and what a patch changed`() {
        val stopped = """{"zerosInputDismissal":"dismissed when the turn stopped"}"""
        val asks =
            read(
                "tool" to """{"toolCallId":"a","rawOutput":{"message":"Denied"}}""",
                "tool" to """{"toolCallId":"b","rawOutput":$stopped}""",
                "tool" to """{"toolCallId":"c","rawInput":{"changes":[{"path":"a.ts","kind":{"type":"delete"}}]}}""",
                "tool" to """{"toolCallId":"d","rawOutput":{"stdout":"Approved"}}""",
            )
        assertEquals(mapOf("a" to Ending.Answered, "b" to Ending.TurnStopped), asks.endings)
        assertEquals(listOf("a.ts"), asks.changes.getValue("c").map { it.path })
        assertEquals(setOf("c"), asks.changes.keys)
    }

    @Test
    fun `rows that make no sense are skipped`() {
        val odd = listOf("", "{", "null", "[]", "7", "{}", """{"rawInput":7,"rawOutput":[]}""")
        val rows = odd.flatMap { listOf("tool" to it, "text" to it, "something new" to it) }
        val asks = read(*rows.toTypedArray(), "tool" to PARKED_PLAN)
        assertEquals(1, asks.waiting.size)
        assertNull(asks.turn)
    }

    @Test
    fun `nothing the worker could change makes a row unreadable`() {
        val rows =
            listOf(
                PARKED_PLAN,
                """{"title":"zeros_workspace:RunLocalCommand","status":"pending","rawInput":{"server":"zeros_workspace",
                "tool":"RunLocalCommand","arguments":{"command":"ls"}}}""",
                """{"title":"User input","status":"completed","rawInput":{"questions":[{"id":"a","prompt":"b",
                "options":[{"id":"c","label":"d"}]}]},"rawOutput":{"zerosQuestion":{"outcome":"answered","summary":"d",
                "answers":[{"prompt":"b","value":"d"}]}}}""",
                """{"kind":"text","role":"agent","text":"# A","codexPlanReady":true}""",
            )
        var count = 0
        for (row: JsonElement in rows.flatMap { Frames.broken(json(it)) }) {
            for (kind in listOf("tool", "text")) {
                val message = Message(0, "m", kind, row.toString(), SENT)
                TranscriptAsks(CHAT).read(listOf(message))
                AnsweredQuestions.read(message, reply = message)
                count++
            }
        }
        assertTrue(count > 500, "only $count")
    }
}
