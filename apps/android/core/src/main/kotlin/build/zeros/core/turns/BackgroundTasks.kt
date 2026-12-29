package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status

internal const val BACKGROUND_TASK = "background_task"

/** The commands that agents sent into the background, from what goes on now and from what the messages kept of them. */
internal class BackgroundTasks(
    rows: List<Row>,
    live: LiveBackground?,
    helperIds: Set<String>,
    seen: SeenTasks,
) {
    /** Each one in its newest state. A program may use the same id again. */
    private val saved: Map<String, BackgroundTask> =
        rows
            .mapNotNull { it.entry as? Entry.Call }
            .filter { it.kind == BACKGROUND_TASK }
            .mapNotNull { call -> call.toTask()?.takeUnless { isHelper(it.id, call.type, helperIds) } }
            .associateBy { it.id }

    val running: List<BackgroundTask> =
        live
            ?.tasks
            ?.distinctBy { it.id }
            ?.filterNot { isHelper(it.id, it.type, helperIds) }
            ?.map { it.toTask(saved[it.id]) }
            ?: saved.values.filter { it.state == Step.State.Running }

    /** The newest of those that are over, so that an open page can say how its task ended. */
    val ended: List<BackgroundTask>

    /** Those that went on when the workspace was last heard of, while nobody knows more. */
    val unheard: List<BackgroundTask>

    init {
        if (live != null) seen.update(running)
        val isRunning = running.mapTo(HashSet()) { it.id }
        val over = seen.ended + saved.filterValues { it.state != Step.State.Running }
        ended = over.values.filter { it.id !in isRunning }.takeLast(MOST_ENDED)
        unheard = if (live == null) seen.running.values.filter { it.id !in isRunning } else emptyList()
    }

    /** A helper has a row of its own already. */
    private fun isHelper(
        id: String,
        type: String?,
        helperIds: Set<String>,
    ) = (type == null || type == HELPER) && id in helperIds
}

/** The tasks that went on while somebody looked. A terminal stands in no message, so nothing else says that it ended. */
internal class SeenTasks {
    var running = emptyMap<String, BackgroundTask>()
        private set

    var ended = emptyMap<String, BackgroundTask>()
        private set

    fun update(now: List<BackgroundTask>) {
        val next = now.associateBy { it.id }
        val gone = (running - next.keys).mapValues { it.value.copy(state = Step.State.Done) }
        val all = (ended - next.keys - gone.keys) + gone
        ended =
            all.entries
                .toList()
                .takeLast(MOST_ENDED)
                .associate { it.toPair() }
        running = next
    }
}

private const val MOST_ENDED = 20

private val Entry.Call.type: String? get() = input.words("taskType")

private fun Entry.Call.toTask(): BackgroundTask? {
    val id = input.words("taskId") ?: return null
    val command = input.words("command")
    val isRunning = status == Status.Running && !wasStopped()
    return BackgroundTask(
        id = id,
        name = input.words("name") ?: command ?: title,
        command = command,
        startedAt = at,
        endedAt = if (isRunning) null else settledAt ?: updatedAt,
        state =
            when {
                isRunning -> Step.State.Running
                wasStopped() -> Step.State.Stopped
                status == Status.Failed -> Step.State.Failed
                else -> Step.State.Done
            },
        hasOutput = hasOutput(command, type),
    )
}

private fun LiveTask.toTask(saved: BackgroundTask?): BackgroundTask {
    val command = command?.takeIf { it.isNotBlank() } ?: saved?.command
    return BackgroundTask(
        id = id,
        name = name.ifBlank { saved?.name ?: command ?: id },
        command = command,
        startedAt = startedAt,
        hasOutput = hasOutput(command, type),
    )
}

private fun hasOutput(
    command: String?,
    type: String?,
): Boolean = command != null && type !in setOf(HELPER, "local_workflow", "scheduled_wakeup")

private const val HELPER = "local_agent"
