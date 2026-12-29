package build.zeros.core.asks

import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

class ViewerAskTest {
    private val start = Message(0, "start", "text", """{"role":"user","turnSummary":{"status":"running"}}""", 1)
    private val questions =
        """
        {"toolKind":"question","status":"in_progress","rawInput":{"questions":[
        {"id":"one","prompt":"First?"},{"id":"two","prompt":"Next?"}]}}
        """.trimIndent()

    private fun read(
        payload: String,
        vararg more: Message,
    ) = Transcript(
        1,
        2 + more.size,
        listOf(start, Message(1, "ask", "tool", payload, 2), *more),
        null,
        null,
    ).viewerAsk()

    @Test
    fun onlyOpenQuestionsInThisTurnCount() {
        assertEquals(listOf("First?", "Next?"), assertIs<ViewerAsk.Questions>(read(questions)).items.map { it.prompt })
        assertNull(read(questions, start.copy(index = 2, id = "next")))
        assertNull(read(questions.replace("in_progress", "completed")))
        for (outcome in listOf("answered", "declined", "skipped")) {
            val output = """"rawOutput":{"zerosQuestion":{"outcome":"$outcome"}}"""
            assertNull(read(questions.dropLast(1) + ",$output}"))
        }
    }

    @Test
    fun anOrdinaryToolNeverAsksForApproval() {
        assertNull(read("""{"toolKind":"execute","status":"pending","rawInput":{"command":"test"}}"""))
        val plan = """
            {"toolKind":"switch_mode","status":"pending","title":"ExitPlanMode","rawInput":{"plan":"Steps"}}
        """
        assertEquals("Steps", assertIs<ViewerAsk.Review>(read(plan)).text)
        assertNull(read(plan.replace("pending", "failed")))
    }
}
