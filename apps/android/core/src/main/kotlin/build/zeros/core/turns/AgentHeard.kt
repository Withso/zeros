package build.zeros.core.turns

import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkProtocol
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What a workspace said about the agent of one chat on this connection. Null stands for what it didn't say. */
internal data class AgentHeard(
    /** False until the workspace answered. */
    val isCurrent: Boolean = false,
    /** Whether the agent itself said something. */
    val hasSpoken: Boolean = false,
    /** Names the agent's process. The next one knows nothing of the tasks of the last one. */
    private val execution: String? = null,
    private val isInTurn: Boolean? = null,
    private val turn: String? = null,
    private val background: LiveBackground? = null,
    /** "running", "idle" or "requires_action". Claude also works between two turns, and rests within one. */
    private val activity: String? = null,
    private val hasWorkflow: Boolean = false,
    private val hasEnded: Boolean = false,
) {
    val now: AgentNow get() = AgentNow(isWorking, background, isGone = hasEnded)

    private val isWorking: Boolean?
        get() {
            val isResting = activity == IDLE && background?.tasks.isNullOrEmpty() && !hasWorkflow
            return when {
                isInTurn == true -> !isResting
                hasWorkflow || (activity != null && activity != IDLE) -> true
                else -> isInTurn
            }
        }

    /** [frame] is about this chat. */
    fun after(frame: LinkFrame): AgentHeard =
        when (frame.type) {
            LinkProtocol.LOADED -> {
                loaded(frame.fields)
            }

            "AGENT_SESSION_UPDATE" -> {
                val update =
                    frame.fields["notification"]
                        .fields
                        ?.get("update")
                        .fields
                of(frame.fields.execution).updated(update).copy(hasSpoken = true)
            }

            else -> {
                this
            }
        }

    private fun loaded(answer: JsonObject): AgentHeard {
        val next = of(answer.execution)
        val snapshot = answer["response"].fields?.get("backgroundTasks").fields
        val isInTurn = answer["promptActive"].flag
        return next.copy(
            isCurrent = true,
            isInTurn = isInTurn,
            turn = next.turn.takeIf { isInTurn == true },
            background = snapshot?.background() ?: NOTHING,
            activity = snapshot?.activity,
        )
    }

    private fun updated(update: JsonObject?): AgentHeard =
        when (update?.get("sessionUpdate").string) {
            "turn_state" -> turned(update?.get("turnId").string, update?.get("state").string == "running")
            "background_tasks_update" -> copy(background = update?.background(), activity = update?.activity)
            "workflow_progress_update" -> copy(hasWorkflow = update?.get("workflows").hasRunning)
            else -> this
        }

    private fun of(execution: String?): AgentHeard =
        if (this.execution == null || execution == null || execution == this.execution) {
            copy(execution = execution ?: this.execution, hasEnded = false)
        } else {
            AgentHeard(isCurrent, hasSpoken, execution, background = NOTHING)
        }

    private fun turned(
        id: String?,
        isRunning: Boolean,
    ): AgentHeard {
        val isOther = turn != null && id != turn
        return when {
            // A new turn begins before the agent does, so what it said last is about the turn before.
            isRunning -> copy(isInTurn = true, turn = id, activity = activity.takeIf { isInTurn == true && !isOther })

            isOther && isInTurn == true -> this

            else -> copy(isInTurn = false, turn = id)
        }
    }

    companion object {
        private const val IDLE = "idle"
        private val NOTHING = LiveBackground(emptyList())

        /** The agent's process has ended. */
        val ended = AgentHeard(isCurrent = true, isInTurn = false, background = NOTHING, hasEnded = true)
    }
}

/** The id that a request to the agent has to name. */
internal val JsonObject.execution: String? get() = words("executionId", "sessionId")

private fun JsonObject.background(): LiveBackground {
    val tasks =
        this["tasks"]
            .elements
            .orEmpty()
            .take(MOST_TASKS)
            .mapNotNull { it.fields?.toTask() }
    return LiveBackground(tasks, isAwaited = this["waiting"].flag == true && tasks.isNotEmpty())
}

private fun JsonObject.toTask(): LiveTask? {
    return LiveTask(
        id = words("taskId") ?: return null,
        name = this["name"].string.orEmpty(),
        type = words("taskType"),
        command = words("command"),
        startedAt = this["startedAt"].whole ?: return null,
    )
}

private val JsonObject.activity: String? get() = this["activity"].fields?.get("state").string

private val JsonElement?.hasRunning: Boolean
    get() = elements.orEmpty().any { it.fields?.get("status").string == "running" }

/** As many as a workspace tells at once. */
private const val MOST_TASKS = 100
