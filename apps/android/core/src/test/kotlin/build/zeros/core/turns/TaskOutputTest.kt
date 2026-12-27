package build.zeros.core.turns

import build.zeros.core.link.text
import build.zeros.core.turns.ChatOnPhone.Companion.task
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What a task in the background printed, and stopping it, on a real link. */
class TaskOutputTest {
    /** A page that shows the output of task "a", which runs. */
    private class Page(
        test: TestScope,
        val chat: ChatOnPhone,
    ) {
        val shown = mutableListOf<Printed?>()
        val reading: Job

        init {
            chat.open(tasks = listOf(task("a")))
            reading = test.backgroundScope.launch { chat.agent.output("a").collect { shown += it } }
            // It asks for the id of the agent first.
            chat.wait(0.seconds)
            chat.loaded(next("AGENT_LOAD_SESSION"), tasks = listOf(task("a")))
        }

        fun next(type: String = "AGENT_BACKGROUND_TASK_OUTPUT"): JsonObject {
            val asked = chat.phone.received().single()
            assertEquals(type, asked.text("type"))
            return asked
        }

        fun prints(
            text: String,
            isCut: Boolean = false,
            asked: JsonObject = next(),
        ) {
            val output = """{"taskId":"a","output":"$text","totalBytes":9,"truncated":$isCut}"""
            chat.phone.machine.result(asked, output)
            chat.wait(0.seconds)
        }
    }

    private fun page(test: suspend TestScope.(Page) -> Unit) = runTest { test(Page(this, ChatOnPhone(this))) }

    @Test
    fun `it is read again and again while the task runs, and once more after its end`() =
        page { page ->
            val asked = page.next()
            assertEquals(
                listOf("claude", "session-1", "session-1", "a"),
                listOf("agentId", "sessionId", "executionId", "taskId").map(asked::text),
            )
            page.prints("one", asked = asked)
            assertEquals(listOf<Printed?>(Printed("one", isCut = false)), page.shown)
            page.chat.wait(1_999.milliseconds)
            assertTrue(
                page.chat.phone
                    .received()
                    .isEmpty(),
            )
            page.chat.wait(1.milliseconds)
            page.prints("two", isCut = true)
            assertEquals(Printed("two", isCut = true), page.shown.last())

            page.chat.background()
            page.prints("three")
            assertEquals(Printed("three", isCut = false), page.shown.last())
            assertTrue(page.reading.isCompleted)
        }

    @Test
    fun `an answer without words is no output`() =
        page { page ->
            page.chat.phone.machine
                .result(page.next(), """{"taskId":"a","output":null}""")
            page.chat.wait(0.seconds)
            assertEquals(listOf<Printed?>(null), page.shown)
        }

    @Test
    fun `colors are taken out`() =
        page { page ->
            page.prints("\\u001b[32mok\\u001b[0m")
            assertEquals("ok", page.shown.single()?.text)
        }

    @Test
    fun `nobody asks after the page is left`() =
        page { page ->
            page.prints("one")
            page.reading.cancel()
            page.chat.wait(1.minutes)
            assertTrue(
                page.chat.phone
                    .received()
                    .isEmpty(),
            )
        }

    @Test
    fun `a task that the workspace doesn't have printed nothing that can be read`() =
        page { page ->
            page.chat.refuse(page.next(), "CLOUD_V2_UNSUPPORTED")
            assertEquals(listOf<Printed?>(null), page.shown)
            assertTrue(page.reading.isCompleted)
        }

    @Test
    fun `a task that can't be read yet is asked for again`() =
        page { page ->
            page.chat.refuse(page.next(), "VALIDATION_FAILED")
            assertEquals(listOf<Printed?>(null), page.shown)
            page.chat.wait(2.seconds)
            page.prints("one")
            assertEquals("one", page.shown.last()?.text)
        }

    @Test
    fun `what was printed stays when the workspace forgets it`() =
        page { page ->
            page.prints("one")
            page.chat.background()
            page.chat.refuse(page.next(), "VALIDATION_FAILED")
            assertEquals(listOf("one"), page.shown.map { it?.text })
            assertTrue(page.reading.isCompleted)
        }

    @Test
    fun `an agent that was started anew is asked under its new id`() =
        page { page ->
            page.prints("one")
            page.chat.wait(2.seconds)
            page.chat.refuse(page.next(), "session-expired")
            page.chat.loaded(page.next("AGENT_LOAD_SESSION"), tasks = listOf(task("a")), execution = "session-2")
            val asked = page.next()
            assertEquals("session-2", asked.text("executionId"))
            page.prints("two", asked = asked)
            assertEquals("two", page.shown.last()?.text)
        }

    @Test
    fun `while the workspace can't be reached, what is there stays, and then it goes on`() =
        page { page ->
            page.prints("one")
            page.chat.phone.breaks(IOException())
            page.chat.wait(5.seconds)
            page.chat.phone.ready()
            page.chat.wait(2.seconds)
            val asked =
                page.chat.phone
                    .received()
                    .associateBy { it.text("type") }
            assertEquals(setOf<String?>("AGENT_LOAD_SESSION", "AGENT_BACKGROUND_TASK_OUTPUT"), asked.keys)
            page.chat.loaded(asked.getValue("AGENT_LOAD_SESSION"), tasks = listOf(task("a")))
            page.prints("two", asked = asked.getValue("AGENT_BACKGROUND_TASK_OUTPUT"))
            assertEquals(listOf("one", "two"), page.shown.map { it?.text })
        }

    private fun stop(test: suspend TestScope.(ChatOnPhone) -> Unit) =
        runTest {
            val chat = ChatOnPhone(this)
            chat.open(tasks = listOf(task("a")))
            test(chat)
        }

    @Test
    fun `stopping comes back when the task is gone`() =
        stop { chat ->
            val stopping = backgroundScope.async { chat.agent.stop("a") }
            chat.wait(0.seconds)
            chat.loaded(chat.phone.received().single(), tasks = listOf(task("a")))
            val asked = chat.phone.received().single()
            assertEquals("AGENT_STOP_BACKGROUND_TASK", asked.text("type"))
            assertEquals("a", asked.text("taskId"))
            chat.phone.machine.result(asked, """{"taskId":"a","accepted":true}""")
            chat.wait(3.seconds)
            assertFalse(stopping.isCompleted)
            chat.background()
            assertTrue(stopping.await())
        }

    @Test
    fun `what can't be stopped goes on`() =
        stop { chat ->
            val stopping = backgroundScope.async { chat.agent.stop("a") }
            chat.wait(0.seconds)
            chat.loaded(chat.phone.received().single(), tasks = listOf(task("a")))
            chat.refuse(chat.phone.received().single(), "VALIDATION_FAILED")
            assertFalse(stopping.await())
            assertEquals(listOf("a"), chat.tasks)
        }
}
