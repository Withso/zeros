package build.zeros.core.turns

import build.zeros.core.turns.SavedRows.call
import build.zeros.core.turns.Step.Result.Progress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

/** The payloads are those of `claude-task-tools.test.ts` on the Mac. */
class TaskListTest {
    private val list = TaskList()

    private fun create(
        id: String,
        subject: String,
    ) = call(
        "task_create",
        "Task Created",
        """{"rawInput":{"subject":"$subject"},"rawOutput":{"task":{"id":"$id","subject":"$subject"}}}""",
        callId = "create-$id",
    )

    private fun update(
        id: String,
        state: String,
        fields: String = "",
        status: String = "completed",
    ) = call("task_update", "Task Updated", """{"rawInput":{"taskId":"$id","status":"$state"}$fields}""", status)

    private fun steps(vararg calls: Entry.Call) = calls.map { list.toSteps(it, isTurnRunning = true).singleOrNull() }

    private fun Step?.tasks() = this?.boxes?.map { box -> assertIs<Box.Tasks>(box).tasks }?.singleOrNull()

    @Test
    fun `each step has the whole list as it is after it`() {
        val steps =
            steps(
                create("1", "Read the code"),
                create("2", "Write tests"),
                update("1", "completed"),
                update("2", "in_progress"),
            )

        assertEquals(List(4) { Step.Kind.Tasks }, steps.map { it?.kind })
        assertEquals(
            listOf<Step.Result?>(Progress(0, 1), Progress(0, 2), Progress(1, 2), Progress(1, 2)),
            steps.map { it?.result },
        )
        assertEquals(
            listOf(Task("Read the code", Task.State.Done), Task("Write tests", Task.State.Running)),
            steps.last().tasks(),
        )
    }

    @Test
    fun `a task that was taken off the list is gone, and a call that failed changed nothing`() {
        val steps =
            steps(
                create("1", "Read the code"),
                create("2", "Drop the old flag"),
                update("2", "deleted"),
                update("1", "completed", status = "failed"),
                update("1", "in_progress"),
            )

        assertEquals(listOf(Task("Read the code", Task.State.Running)), steps.last().tasks())
    }

    @Test
    fun `a task from before the first message that is here has only its number`() {
        val said =
            call(
                "task_create",
                "Task Created",
                """{"rawInput":{"subject":"Ship it"},"rawOutput":"Task #7 created successfully: Ship it"}""",
            )

        val steps = steps(update("4", "in_progress"), said, update("7", "completed"))

        assertEquals(
            listOf(Task("Task 4", Task.State.Running), Task("Ship it", Task.State.Done)),
            steps.last().tasks(),
        )
    }

    @Test
    fun `the list of a helper is not the list of the chat`() {
        val ofHelper = update("1", "completed", ""","parentToolId":"call-9"""")

        val steps = steps(create("1", "Read the code"), ofHelper, update("1", "in_progress"))

        assertNull(steps[1].tasks())
        assertEquals(listOf(Task("Read the code", Task.State.Running)), steps.last().tasks())
    }

    @Test
    fun `any other call passes through`() {
        val read = call("read", "Read", """{"rawInput":{"file_path":"a.kt"}}""")

        assertEquals(read.toSteps(isTurnRunning = true), list.toSteps(read, isTurnRunning = true))
    }

    @Test
    fun `a change of a few tasks shows all of them`() {
        val audit = """{"id":"1","content":"Audit","status":"completed"}"""
        val all = """[$audit,{"id":"2","content":"Repair","status":"pending"}]"""
        val fields = """{"rawInput":{"todos":[$audit]},"rawOutput":{"status":"success","value":{"todos":$all}}}"""
        val step = steps(call("other", "Updating todos", fields)).single()
        assertEquals(Progress(1, 2), step?.result)
        assertEquals(listOf("Audit", "Repair"), step.tasks()?.map { it.text })
    }
}
