package build.zeros.core.asks

import build.zeros.core.asks.Answered.Outcome
import build.zeros.core.asks.Answered.Questions.Item
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

class AnsweredQuestionsTest {
    private fun read(payload: String) = AnsweredQuestions.read(message("m1", payload.trimIndent()))

    private fun questions(
        questions: String,
        output: String,
    ): Answered.Questions {
        val input = """"rawInput":{"questions":$questions},"rawOutput":{"zerosQuestion":$output}"""
        val row = """{"kind":"tool","title":"User input","toolKind":"question","status":"completed",$input}"""
        return assertIs<Answered.Questions>(read(row))
    }

    private val asked = """[{"id":"env","prompt":"Which environment?","question":"Which environment?","options":[]},
        {"id":"token","prompt":"API token?","options":[],"secret":true}]"""

    private fun plan(
        state: String,
        text: String = "Before\\n## Add the change ##\\nStep 1",
    ) = read("""{"kind":"tool","title":"ExitPlanMode","rawInput":{"plan":"$text"},$state}""")

    private fun permission(output: String) =
        read("""{"kind":"tool","toolCallId":"i0","title":"Run: ls","status":"completed","rawOutput":$output}""")

    @Test
    fun `a settled question keeps its ending even before the stamp arrives`() {
        val row = message("q", """{"kind":"tool","toolKind":"question","rawInput":{"questions":$asked}}""")
        assertNull(AnsweredQuestions.read(row))
        for (reason in listOf("expired", "stopped", "turn-ended")) {
            val result = buildJsonObject { put("reason", reason) }
            val answer = assertIs<Answered.Questions>(AnsweredQuestions.read(row.copy(result = result)))
            assertEquals(if (reason == "expired") Outcome.NoTime else Outcome.Stopped, answer.outcome)
            assertEquals(listOf("Which environment?", "API token?"), answer.items.map { it.question })
        }
    }

    @Test
    fun `answers in the words of the card, and a secret without its words`() {
        val answered =
            questions(
                asked,
                """{"outcome":"answered","summary":"Staging · (secret answer hidden)","answers":[
                {"prompt":"Which environment?","value":"Staging"},
                {"prompt":"API token?","value":"(secret answer hidden)"}]}""",
            )
        assertEquals(Outcome.Yes, answered.outcome)
        val items = listOf(Item("Which environment?", "Staging", isSecret = false), Item("API token?", null, true))
        assertEquals(items, answered.items)
    }

    @Test
    fun `a secret stays hidden even if a server forgot to`() {
        val output = """{"outcome":"answered","answers":[{"prompt":"Which environment?","value":"Staging"},
            {"prompt":"API token?","value":"sk-1"}]}"""
        assertEquals(Item("API token?", null, isSecret = true), questions(asked, output).items.last())
        assertEquals(false, "sk-1" in questions(asked, output).toString())
    }

    @Test
    fun `Claude's recommendation isn't part of the answer`() {
        val asked =
            """[{"id":"q0","question":"Which loader?","options":[{"id":"o0","label":"Run stream (Recommended)"},
            {"id":"o1","label":"Agent puzzle"}]}]"""
        val output =
            """{"outcome":"answered","answers":[{"prompt":"Which loader?",
            "value":"Run stream (Recommended), Agent puzzle"}]}"""
        assertEquals("Run stream, Agent puzzle", questions(asked, output).items.single().answer)
    }

    @Test
    fun `a form says what each field is called and which stayed empty`() {
        val skip = """[{"id":"__zeros_omit__","label":"Skip (optional)"}]"""
        val asked =
            """[{"id":"title","prompt":"linear is requesting\n\nTitle","mcpField":{"label":"Title"},"options":[]},
            {"id":"due","prompt":"Due","mcpField":{"label":"Due date"},"options":$skip},
            {"id":"note","prompt":"Note","mcpField":{"label":"Note"},"options":$skip}]"""
        val output =
            """{"outcome":"answered","answers":[{"prompt":"linear is requesting\n\nTitle","value":"Crash"},
            {"prompt":"Due","value":"Skip (optional)"},{"prompt":"Note","value":"(empty string)"}]}"""
        assertEquals(
            listOf(Item("Title", "Crash", false), Item("Due date", null, false), Item("Note", "", false)),
            questions(asked, output).items,
        )
    }

    @Test
    fun `what nobody answered still says what was asked, and why`() {
        val outcomes =
            mapOf(
                """"skipped","summary":"Skipped"""" to Outcome.Dismissed,
                """"skipped"""" to Outcome.Dismissed,
                """"skipped","summary":"dismissed after 15 minutes without an answer"""" to Outcome.NoTime,
                """"skipped","summary":"dismissed when the turn stopped"""" to Outcome.Stopped,
                """"declined","summary":"Declined"""" to Outcome.No,
            )
        for ((output, outcome) in outcomes) {
            val answered = questions(asked, """{"outcome":$output}""")
            assertEquals(outcome, answered.outcome, output)
            assertEquals(listOf("Which environment?", "API token?"), answered.items.map { it.question })
            assertEquals(listOf(null, null), answered.items.map { it.answer })
        }
        val none = """{"outcome":"answered","answers":[{"prompt":"Which environment?","value":"(no answer)"}]}"""
        assertNull(questions(asked, none).items.first().answer)
    }

    @Test
    fun `answers without their questions are still told`() {
        val output = """{"outcome":"answered","answers":[{"prompt":"Which one?","value":"This"}]}"""
        assertEquals(listOf(Item("Which one?", "This", false)), questions("7", output).items)
        val input = """"rawInput":{"questions":$asked},"rawOutput":{"zerosQuestion":{"outcome":"something new"}}"""
        assertNull(read("""{"title":"User input",$input}"""))
    }

    @Test
    fun aToolFailureDoesNotProveARejection() {
        val failure = """"status":"failed","rawOutput":{"error":"Disconnected"}"""
        assertNull(plan(failure))
    }

    @Test
    fun `a decision about a plan`() {
        val approved =
            assertIs<Answered.PlanReview>(plan(""""status":"completed","rawOutput":{"message":"Approved"}"""))
        assertEquals(Outcome.Yes to "Add the change", approved.outcome to approved.title)
        assertEquals("Before\n## Add the change ##\nStep 1", approved.text)
        val dismissed = """"status":"failed","rawOutput":{"zerosInputDismissal":"dismissed when the turn stopped"}"""
        val outcomes =
            mapOf(
                """"status":"failed","rawOutput":{"message":"Denied"}""" to Outcome.No,
                dismissed to Outcome.Stopped,
                """"status":"completed","rawOutput":{"ok":true}""" to Outcome.Yes,
            )
        for ((state, outcome) in outcomes) {
            assertEquals(outcome, assertIs<Answered.PlanReview>(plan(state)).outcome, state)
        }
        assertNull(plan(""""status":"pending","rawOutput":{"zerosPlanReview":"2b7e"}"""), "it still waits")
        val short = plan(""""status":"completed"""", text = "Just do it\\n- a")
        assertEquals("Just do it", assertIs<Answered.PlanReview>(short).title)
    }

    @Test
    fun `only the recorded decision for this reply decides the plan`() {
        val plan = message("m1", """{"role":"agent","text":"# Codex","codexPlanReady":true}""", "text")

        fun read(
            reply: String?,
            result: PlanResult? = null,
        ) = AnsweredQuestions.read(
            plan,
            reply?.let { message("m2", """{"role":"user","text":"$it"}""", "text") },
            result,
        )
        assertNull(read(null))
        assertNull(read("Smaller"))
        val yes = "Implement the approved plan.\n\nKeep the tests"
        assertNull(read(yes))
        assertNull(read(yes, PlanResult(true, "another")))
        val no = Answered.PlanReview(Outcome.No, "Codex", "# Codex")
        assertEquals(no, read("Smaller", PlanResult(false, "m2")))
        assertEquals(Outcome.Yes, assertIs<Answered.PlanReview>(read(yes, PlanResult(true, "m2"))).outcome)
    }

    @Test
    fun `what a step was allowed, until it has a result of its own`() {
        assertEquals(Answered.Permission(Outcome.Yes), permission("""{"message":"Approved"}"""))
        assertEquals(Answered.Permission(Outcome.No), permission("""{"message":"Denied"}"""))
        val late = "dismissed after 15 minutes without an answer"
        assertEquals(
            Answered.Permission(Outcome.NoTime),
            permission("""{"message":"Denied","zerosInputDismissal":"$late"}"""),
        )
        assertNull(permission("""{"message":"Approved","exitCode":0}"""), "a tool said that")
        assertNull(permission("""{"message":"Hello"}"""))
        assertNull(permission(""""Approved""""))
        assertNull(permission("null"))
    }

    @Test
    fun `any other message is none`() {
        assertNull(read("""{"kind":"tool","title":"Bash"}"""))
        assertNull(read("no json"))
        val text = message("m1", """{"role":"agent","text":"Approved"}""", "text")
        assertNull(AnsweredQuestions.read(text, reply = text))
        assertNull(AnsweredQuestions.read(text.copy(kind = "something new")))
    }
}
