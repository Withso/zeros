package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a page that is open over the chat finds of itself in each new state of the chat. */
class ChatPageTest {
    /** One helper is done and sent out another, one goes on in the background, and the agent works again. */
    private val page =
        Story()
            .apply {
                asks("first", summary = Story.summary("running", 1))
                reads("Home.kt")
                sends("Outer")
                reads("Outer.kt", parent = "call-help-Outer")
                sends("Inner", parent = "call-help-Outer")
                reads("Inner.kt", parent = "call-help-Inner")
                says("Inner says", parent = "call-help-Inner")
                ends("help-Inner")
                says("Outer says", parent = "call-help-Outer")
                ends("help-Outer")
                sends("Behind")
                reads("Behind.kt", parent = "call-help-Behind")
                says("Behind says", parent = "call-help-Behind")
                sends("Deep", parent = "call-help-Behind")
                reads("Deep.kt", parent = "call-help-Deep")
                runs("ls", status = Status.Running, parent = "call-help-Deep")
                background("server", command = "pnpm dev")
                background("build", command = "pnpm build", status = Status.Completed)
                says("The answer")
                turn("ask-first", "completed")
                asks("second", summary = Story.summary("running", 2))
                reads("Now.kt")
                runs("test", status = Status.Running)
            }.page()

    @Test
    fun `helpers are found in the messages, in the background and in each other`() {
        assertEquals(listOf("help-Behind"), page.background.helpers.map { it.id })
        for (name in listOf("Outer", "Inner", "Behind", "Deep")) assertEquals(name, page.helper("help-$name")?.name)
    }

    @Test
    fun `steps are found in groups, behind the live line and in every helper`() {
        for (file in listOf("Home.kt", "Now.kt", "Outer.kt", "Inner.kt", "Behind.kt", "Deep.kt")) {
            assertEquals(file, page.step("read-$file")?.subject)
        }
        assertEquals(Step.State.Running, page.step("run-test")?.state)
        assertEquals(Step.State.Running, page.step("run-ls")?.state)
    }

    @Test
    fun `groups are found in the messages, behind the live line and in every helper`() {
        val shown = page.items.filterIsInstance<Group>()
        val helpers = listOf("Outer", "Inner", "Behind", "Deep").map { assertNotNull(page.helper("help-$it")) }
        val theirs = helpers.flatMap { it.items }.filterIsInstance<Group>()
        assertTrue(shown.isNotEmpty() && theirs.size >= 3 && page.open.size == 2)
        for (group in shown + theirs + page.open) assertEquals(group, page.group(group.id))
    }

    @Test
    fun `words are found in the messages and in every helper`() {
        for (name in listOf("Inner", "Outer", "Behind")) assertEquals("$name says", page.said("say-$name says")?.text)
        assertTrue(assertNotNull(page.said("say-The answer")).isAnswer)
    }

    @Test
    fun `tasks are found while they run and when they are over`() {
        assertEquals(Step.State.Running, page.task("server")?.state)
        assertEquals("pnpm build", page.task("build")?.command)
        assertFalse(page.background.tasks.any { it.id == "build" })
    }

    @Test
    fun `messages of the person and ends of turns are found in the messages`() {
        assertEquals("second", page.asked("ask-second")?.text)
        val end = page.items.filterIsInstance<TurnEnd>().single()
        assertEquals(end.details, assertNotNull(page.details(end.id)))
    }

    @Test
    fun `an id of something else finds nothing`() {
        val lookups =
            mapOf<String, (String) -> Any?>(
                "ask-first" to page::asked,
                "help-Outer" to page::helper,
                "read-Home.kt" to page::step,
                "say-The answer" to page::said,
                "end-say-The answer" to page::details,
                "server" to page::task,
            )
        for ((own, find) in lookups) {
            for (id in lookups.keys + "" + "nothing") assertEquals(id == own, find(id) != null, "$own, $id")
        }
        assertNull(page.group("nothing"))
    }
}
