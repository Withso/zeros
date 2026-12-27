package build.zeros.core.turns

import build.zeros.core.asks.Answered
import build.zeros.core.turns.Entry.Call.Status
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** A chat that a test writes down message by message. Every message takes a second. */
internal class Story(
    var state: LiveState = LiveState(),
) {
    val entries = mutableListOf<Entry>()
    var opening: Entry.Person? = null
    var isComplete = true
    var clock = 0L
        private set

    private val reader = PageReader()
    private val answered = mutableMapOf<String, Answered>()

    fun page(): ChatPage =
        reader.read(entries.map { Row(it, answered[it.id]) }, opening?.let { Row(it) }, isComplete, state)

    fun sketch(): List<String> = page().items.map { it.sketch() }

    private fun add(entry: Entry): String {
        entries += entry
        return entry.id
    }

    private fun next(): Long {
        clock += SECOND
        return clock
    }

    fun asks(
        text: String,
        id: String = "ask-$text",
        summary: Entry.Summary? = summary("completed", clock + SECOND),
        hasChanges: Boolean = false,
        joins: String? = null,
        isReadable: Boolean = true,
    ) = add(Entry.Person(id, next(), text, emptyList(), summary?.copy(hasChanges = hasChanges), joins, isReadable))

    /** Ends the turn of the message [id], or changes how it stands. */
    fun turn(
        id: String,
        status: String,
    ) = change<Entry.Person>(id) {
        it.copy(summary = summary(status, it.at, if (status == "running") null else next()))
    }

    fun says(
        text: String,
        id: String = "say-$text",
        phase: String? = null,
        parent: String? = null,
        isQuiet: Boolean = false,
        isRetracted: Boolean = false,
    ) = add(Entry.Words(id, next(), parent, text, phase, messageId = null, isRetracted, isQuiet, updatedAt = null))

    fun thinks(
        text: String,
        parent: String? = null,
    ) = add(Entry.Thought("think-$text", next(), parent, text, false, duration = null, messageId = null, null))

    fun calls(
        kind: String,
        id: String,
        input: JsonObject = JsonObject(emptyMap()),
        status: Status = Status.Completed,
        output: JsonElement? = null,
        parent: String? = null,
        title: String = kind,
        content: List<JsonObject> = emptyList(),
        mergeKey: String? = null,
    ): String {
        val at = next()
        val end = if (status == Status.Running) null else next()
        return add(
            Entry.Call(
                id = id,
                at = at,
                parent = parent,
                callId = "call-$id",
                nativeId = null,
                title = title,
                kind = kind,
                status = status,
                input = input,
                rawInput = input,
                rawOutput = output,
                content = content,
                mergeKey = mergeKey,
                isQuiet = false,
                updatedAt = end ?: at,
                settledAt = end,
            ),
        )
    }

    fun reads(
        path: String,
        id: String = "read-$path",
        status: Status = Status.Completed,
        parent: String? = null,
    ) = calls("read", id, fields("file_path" to path), status, parent = parent)

    fun edits(
        path: String,
        id: String = "edit-$path",
        status: Status = Status.Completed,
        mergeKey: String? = null,
    ) = calls("edit", id, change(path), status, mergeKey = mergeKey)

    fun runs(
        command: String,
        id: String = "run-$command",
        status: Status = Status.Completed,
        parent: String? = null,
    ) = calls("execute", id, fields("command" to command), status, parent = parent)

    fun sends(
        task: String,
        status: Status = Status.Running,
        report: String? = null,
        parent: String? = null,
        agentId: String? = null,
    ) = calls(
        kind = "subagent",
        id = "help-$task",
        input = fields("description" to task, "prompt" to "Please: $task"),
        status = status,
        output = agentId?.let { fields("agentId" to it) },
        parent = parent,
        title = "Agent",
        content = listOfNotNull(report?.let(::words)),
    )

    fun background(
        taskId: String,
        command: String? = null,
        type: String? = "local_bash",
        status: Status = Status.Running,
        output: JsonObject? = null,
        id: String = "task-$taskId",
    ) = calls(
        kind = "background_task",
        id = id,
        input = fields("taskId" to taskId, "name" to "Task $taskId", "taskType" to type, "command" to command),
        status = status,
        output = output,
    )

    /** The person says yes or no to a plan. */
    fun decides(
        title: String,
        isApproved: Boolean = true,
        parent: String? = null,
    ): String {
        val outcome = if (isApproved) Answered.Outcome.Yes else Answered.Outcome.No
        val status = if (isApproved) Status.Completed else Status.Failed
        return calls(PLAN, "plan-$title", fields("plan" to "# $title"), status, parent = parent, title = "ExitPlanMode")
            .also { answered[it] = Answered.PlanReview(outcome, title, "# $title") }
    }

    fun answers(
        question: String,
        answer: String,
    ): String =
        calls("question", "question-$question").also {
            answered[it] =
                Answered.Questions(
                    Answered.Outcome.Yes,
                    listOf(Answered.Questions.Item(question, answer, isSecret = false)),
                )
        }

    fun compacts(
        status: Status,
        trigger: String = "auto",
        id: String = "compact",
    ) = calls("compaction", id, fields("trigger" to trigger), status)

    fun agentSwitches(
        to: String,
        from: String = "other",
        axis: String = "permission",
    ) = add(Entry.Switch("switch-$to", next(), axis, from, to, isByPerson = false))

    fun warns(code: String? = null) = add(Entry.Notice("notice-$code", next(), null, code, "Something is wrong"))

    fun sendsUnknown(
        id: String,
        parent: String? = null,
    ) = add(Entry.Unknown(id, next(), parent))

    fun ends(
        id: String,
        status: Status = Status.Completed,
        report: String? = null,
        output: JsonElement? = null,
    ) = change<Entry.Call>(id) {
        val end = next()
        it.copy(
            status = status,
            updatedAt = end,
            settledAt = end,
            content = listOfNotNull(report?.let(::words)),
            rawOutput = output ?: it.rawOutput,
        )
    }

    inline fun <reified E : Entry> change(
        id: String,
        change: (E) -> E,
    ) {
        val place = entries.indexOfFirst { it.id == id }
        entries[place] = change(entries[place] as E)
    }

    companion object {
        const val SECOND = 1000L

        fun summary(
            status: String,
            startedAt: Long,
            endedAt: Long? = if (status == "running") null else startedAt + 60 * SECOND,
        ) = Entry.Summary(startedAt, endedAt, status, null, "claude", "claude-opus-5-6[1m]", "high", usage = null)

        fun fields(vararg fields: Pair<String, String?>): JsonObject =
            JsonObject(fields.toMap().filterValues { it != null }.mapValues { JsonPrimitive(it.value) })

        fun words(text: String): JsonObject =
            buildJsonObject {
                put("type", "content")
                putJsonObject("content") {
                    put("type", "text")
                    put("text", text)
                }
            }

        private fun change(path: String) = fields("file_path" to path, "old_string" to "one", "new_string" to "two")
    }
}

/** An item on one line. A group shows what it counts, and "…" stands for what still goes on. */
internal fun ChatItem.sketch(): String =
    when (this) {
        is Asked -> "> $text"
        is Group -> sketch()
        is Said -> (if (isAnswer) "answer: " else "") + text + (if (isBeingWritten) "…" else "")
        is TurnEnd -> "end"
        is Helpers -> "helpers: " + helpers.joinToString { "${it.name} ${it.state}" }
        is Turning -> "-- $what"
        is Decided -> answered.sketch()
        is StoppedTurn -> "-- stopped $stopped"
        is Unreadable -> "unreadable"
        is Working -> now.sketch() + "…" + opens?.let { " opens $it" }.orEmpty()
    }

private fun Answered.sketch(): String =
    when (this) {
        is Answered.PlanReview -> "plan $title: $outcome"
        is Answered.Questions -> items.joinToString { "${it.question} ${it.answer}" }
        is Answered.Permission -> "$outcome"
    }

private fun Group.sketch(): String =
    counts.joinToString(prefix = "[", postfix = "]") { "${it.activity} ${it.times}" + if (it.isRunning) "…" else "" } +
        if (failed == 0) "" else " $failed failed"

internal fun Now.sketch(): String =
    when (this) {
        is Now.Doing -> "${step.kind} ${step.subject}"
        else -> toString()
    }
