package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.fields
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BackgroundTasksTest {
    private val Story.tasks get() = page().background.tasks

    private fun Story.serves() {
        asks("start the preview")
        runs("pnpm dev")
        background("t1", "pnpm dev")
        says("It keeps running.")
    }

    @Test
    fun `commands that go on stand in the background and not among the steps`() {
        val story = Story().apply { serves() }
        assertEquals(listOf("> start the preview", "[Ran 1]", "answer: It keeps running.", "end"), story.sketch())
        val task = story.tasks.single()
        assertEquals("t1", task.id)
        assertEquals("Task t1", task.name)
        assertEquals("pnpm dev", task.command)
        assertTrue(task.hasOutput)
    }

    @Test
    fun `the live state decides what goes on`() {
        val story = Story().apply { serves() }
        story.state = LiveState(background = LiveBackground(emptyList()))
        assertTrue(story.tasks.isEmpty())
        val terminal = LiveTask("t2", "pnpm test --watch", "codex_terminal", "pnpm test --watch", 7)
        val known = LiveTask("t1", "", null, null, 9)
        story.state = LiveState(background = LiveBackground(listOf(terminal, known, known)))
        assertEquals(listOf("t2", "t1"), story.tasks.map { it.id })
        assertEquals(listOf("pnpm test --watch", "Task t1"), story.tasks.map { it.name })
        assertEquals(listOf(true, true), story.tasks.map { it.hasOutput }, "the command is in the messages")
    }

    @Test
    fun `what is over can still be opened`() {
        val story = Story().apply { serves() }
        story.ends("task-t1", Status.Failed, output = fields("error" to "Port in use"))
        assertTrue(story.page().background.isEmpty)
        val task = assertNotNull(story.page().task("t1"))
        assertEquals(Step.State.Failed, task.state)
        assertEquals(story.clock, task.endedAt)
        story.change<Entry.Call>("task-t1") { it.copy(rawOutput = fields("status" to "killed")) }
        assertEquals(Step.State.Stopped, story.page().task("t1")?.state)
        assertNull(story.page().task("t9"))
    }

    @Test
    fun `a terminal that is gone is over, though no message says so`() {
        val story = Story()
        val terminal = LiveTask("t2", "pnpm test --watch", "codex_terminal", "pnpm test --watch", 7)
        story.state = LiveState(background = LiveBackground(listOf(terminal)))
        assertEquals(Step.State.Running, story.page().task("t2")?.state)
        story.state = LiveState(background = null)
        assertTrue(story.page().background.isEmpty, "nobody knows")
        assertEquals(Step.State.Running, story.page().task("t2")?.state, "an open page stays")
        story.state = LiveState(background = LiveBackground(emptyList()))
        assertEquals(Step.State.Done, story.page().task("t2")?.state)
        assertTrue(story.page().background.isEmpty)
        story.state = LiveState(background = LiveBackground(listOf(terminal)))
        assertEquals(Step.State.Running, story.page().task("t2")?.state)
    }

    @Test
    fun `an id that is used again means the newest task`() {
        val story =
            Story().apply {
                background("t1", "one", status = Status.Completed, id = "first")
                background("t1", "two", id = "second")
            }
        assertEquals(listOf("two"), story.tasks.map { it.command })
        assertEquals("two", story.page().task("t1")?.command)
        assertTrue(story.page().endedTasks.isEmpty())
    }

    @Test
    fun `only commands have an output to read`() {
        val story =
            Story().apply {
                background("t1", "node flow.js", type = "local_workflow")
                background("t2", "wake", type = "scheduled_wakeup")
                background("t3")
                background("t4", "pnpm dev", type = null)
            }
        assertEquals(listOf(false, false, false, true), story.tasks.map { it.hasOutput })
    }

    @Test
    fun `a long chat keeps only the last tasks that are over`() {
        val story = Story()
        repeat(200) { story.background("t$it", "run $it", status = Status.Completed) }
        val ended = story.page().endedTasks
        assertEquals("t199", ended.last().id)
        assertTrue(ended.size < 50)
    }

    @Test
    fun `a task without an id is nothing that one could stop`() {
        val story = Story().apply { calls("background_task", "odd", status = Status.Running) }
        assertTrue(story.tasks.isEmpty())
        assertTrue(story.sketch().isEmpty())
    }
}
