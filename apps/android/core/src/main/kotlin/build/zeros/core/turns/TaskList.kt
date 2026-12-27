package build.zeros.core.turns

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The list of what an agent still has to do. Claude only says what is new in it, so the whole list comes out of all
 * calls from the beginning of the chat, in their order and each of them once.
 */
internal class TaskList {
    private val tasks = LinkedHashMap<String, Task>()

    /** The steps of any call. One that changes the list shows the list as it is after it. */
    fun toSteps(
        call: Entry.Call,
        isTurnRunning: Boolean,
    ): List<Step> {
        val steps = call.toSteps(isTurnRunning)
        // A helper keeps a list of its own.
        if (call.kind !in CHANGES || call.parent != null || call.status == Entry.Call.Status.Failed) return steps
        change(call)
        return steps.map { it.withTasks(tasks.values.toList()) }
    }

    private fun change(call: Entry.Call) {
        val output = call.rawOutput.fields
        val told = output?.get("task").fields
        val id =
            call.input.id("taskId")
                ?: output?.id("taskId")
                ?: told?.id("id")
                ?: SPOKEN_ID.find(call.output().text)?.groupValues?.get(1)
        val key = id ?: "call:${call.callId}"
        val status =
            call.input["status"].string
                ?: output
                    ?.get("statusChange")
                    .fields
                    ?.get("to")
                    .string
        if (status == "deleted") {
            tasks.remove(key)
            return
        }
        val old = tasks[key]
        val name = call.input.words("subject") ?: told?.words("subject") ?: old?.text
        val text = name ?: "Task ${id ?: return}"
        if (old == null && tasks.size >= MOST_TASKS) return
        tasks[key] = Task(text.oneLine(), status?.let(::taskState) ?: old?.state ?: Task.State.Open)
    }
}

/** The list of an agent that always says the whole of it. Null if a call has none. */
internal fun Entry.Call.tasks(): List<Task>? {
    val asked = input["todos"].elements ?: return null
    // Cursor may ask for a change of only some tasks, and answers with all of them.
    val all = rawOutput.resultValue()?.get("todos").elements ?: asked
    return all.take(MOST_TASKS).mapNotNull { it.fields?.toTask() }
}

internal fun Step.withTasks(tasks: List<Task>): Step =
    if (tasks.isEmpty()) {
        this
    } else {
        copy(
            result = Step.Result.Progress(tasks.count { it.state == Task.State.Done }, tasks.size),
            boxes = listOf(Box.Tasks(tasks)),
        )
    }

private fun JsonObject.toTask(): Task? {
    val text = words("content", "text", "title", "subject", "activeForm") ?: return null
    val status = this["status"].string.orEmpty()
    // What nobody will do any more is no longer part of the list.
    return if (status.startsWith("cancel")) null else Task(text.oneLine(), taskState(status))
}

private fun taskState(status: String): Task.State =
    when (status) {
        "completed", "done" -> Task.State.Done
        "in_progress", "inProgress" -> Task.State.Running
        else -> Task.State.Open
    }

/** An id is a word or a number. */
private fun JsonObject.id(key: String): String? {
    val value: JsonElement? = this[key]
    return value.string?.takeIf { it.isNotBlank() } ?: value.whole?.toString()
}

private val CHANGES = setOf("task_create", "task_update")
private val SPOKEN_ID = Regex("\\bTask\\s+#?([\\w.-]+)\\b", RegexOption.IGNORE_CASE)
private const val MOST_TASKS = 500
