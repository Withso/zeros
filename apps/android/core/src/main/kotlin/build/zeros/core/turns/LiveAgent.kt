package build.zeros.core.turns

import build.zeros.core.CloudFailure
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.text
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** What the agent of a chat does at this moment. Null for what nobody knows, as in [LiveState]. */
public data class AgentNow(
    val isWorking: Boolean? = null,
    val background: LiveBackground? = null,
    /** Its process has ended, or the workspace sleeps. */
    val isGone: Boolean = false,
)

/** What a task in the background printed. */
public data class Printed(
    /** Without colors and cursor movements. */
    val text: String,
    /** Only the end of it. */
    val isCut: Boolean,
)

/**
 * The agent of one chat, as the live connection tells of it. It only listens while the [link] is open, and a screen has
 * to keep it open.
 */
public class LiveAgent(
    private val link: WorkspaceLink,
    private val chatId: String,
    private val agentId: String,
    scope: CoroutineScope,
) {
    public val now: StateFlow<AgentNow> =
        channelFlow {
            val heard = MutableStateFlow(AgentHeard())
            launch { listen(heard) }
            val tasks = TaskSnapshot()
            combine(heard, link.state, tasks::now).collect(::send)
        }.stateIn(scope, SharingStarted.WhileSubscribed(GRACE, replayExpirationMillis = 0), AgentNow())

    private class TaskSnapshot {
        private var sleepingTasks: LiveBackground? = null

        fun now(
            said: AgentHeard,
            state: LinkState,
        ): AgentNow =
            when {
                // Sleep cannot confirm that a background command ended.
                state == LinkState.Asleep -> {
                    val ended = AgentHeard.ended.now
                    sleepingTasks = said.now.background ?: sleepingTasks
                    ended.copy(background = sleepingTasks)
                }

                state == LinkState.Open && said.isCurrent -> {
                    sleepingTasks = null
                    said.now
                }

                else -> {
                    AgentNow(background = sleepingTasks)
                }
            }
    }

    /**
     * What a task printed, again and again while it runs, and once more when it is over. Null if the workspace doesn't
     * have it, or not any more. Nothing comes while the workspace can't be reached.
     */
    public fun output(task: String): Flow<Printed?> =
        flow {
            val questions = Questions(task)
            var hasPrinted = false
            while (true) {
                val isOver = now.value.isWithout(task)
                val (printed, failure) =
                    try {
                        questions.ask("AGENT_BACKGROUND_TASK_OUTPUT", READING).fields?.printed() to null
                    } catch (failure: CloudFailure) {
                        null to failure
                    }
                if (failure?.isPassing == true) {
                    link.state.first { it == LinkState.Open }
                    delay(PAUSE)
                    continue
                }
                // What is on the screen stays there when the workspace forgets it.
                if (printed != null || !hasPrinted) emit(printed)
                hasPrinted = hasPrinted || printed != null
                if (isOver || (failure != null && failure.code != NOT_READABLE)) return@flow
                withTimeoutOrNull(PAUSE) { now.first { it.isWithout(task) } }
            }
        }

    /** Comes back when the task is gone, or with false when it can't be stopped. The agent itself goes on. */
    public suspend fun stop(task: String): Boolean {
        try {
            Questions(task).ask("AGENT_STOP_BACKGROUND_TASK", STOPPING)
        } catch (_: CloudFailure) {
            return false
        }
        withTimeoutOrNull(STOPPING) { now.first { it.isWithout(task) } }
        return true
    }

    /** The link asks for the chat each time it opens, for as long as the screen keeps it open for this chat. */
    private suspend fun listen(heard: MutableStateFlow<AgentHeard>): Unit =
        coroutineScope {
            var asking: Job? = null
            var pause = PAUSE
            link.frames.collect { frame ->
                if (frame.type == LinkProtocol.READY) {
                    asking?.cancel()
                    pause = PAUSE
                    heard.value = AgentHeard()
                } else if (frame.fields.text("chatId") == chatId) {
                    val code = frame.fields.text("code")
                    when {
                        frame.type != LinkFrame.NOT_LOADED -> {
                            heard.update { it.after(frame) }
                        }

                        // If it said something in the meantime, it began after it was asked for.
                        code in PASSING || (code == ENDED && heard.value.hasSpoken) -> {
                            asking?.cancel()
                            val wait = pause
                            asking =
                                launch {
                                    delay(wait)
                                    heard.update { it.copy(hasSpoken = false) }
                                    askAgain()
                                }
                            pause = minOf(pause * 2, LONGEST_PAUSE)
                        }

                        else -> {
                            heard.value = if (code == ENDED) AgentHeard.ended else AgentHeard(isCurrent = true)
                        }
                    }
                }
            }
        }

    /** The answer comes as a frame, as the one to the link itself. */
    private suspend fun askAgain() {
        try {
            load()
        } catch (_: CloudFailure) {
            // Either that came as a frame as well, or the link opens anew.
        }
    }

    /** What the workspace tells of the agent if it runs. It is never started for that. */
    private suspend fun load(): JsonObject {
        val fields =
            mapOf(
                "agentId" to JsonPrimitive(agentId),
                "chatId" to JsonPrimitive(chatId),
                "adoptOnly" to JsonPrimitive(true),
            )
        return link.ask(LinkProtocol.LOAD, JsonObject(fields), LOADING).fields ?: JsonObject(emptyMap())
    }

    /** Asks about one task. The agent has another id each time it was started. */
    private inner class Questions(
        private val task: String,
    ) {
        private var execution: String? = null

        suspend fun ask(
            type: String,
            timeout: Duration,
        ): JsonElement {
            execution?.let { known ->
                try {
                    return ask(type, timeout, known)
                } catch (failure: CloudFailure) {
                    if (failure.code != ENDED) throw failure
                }
            }
            return ask(type, timeout, load().execution.orEmpty().also { execution = it })
        }

        private suspend fun ask(
            type: String,
            timeout: Duration,
            execution: String,
        ): JsonElement {
            val fields =
                mapOf(
                    "agentId" to agentId,
                    "sessionId" to execution,
                    "executionId" to execution,
                    "taskId" to task,
                )
            return link.ask(type, JsonObject(fields.mapValues { JsonPrimitive(it.value) }), timeout)
        }
    }

    private companion object {
        val PAUSE: Duration = 2.seconds
        val LONGEST_PAUSE: Duration = 30.seconds

        /** As long as the link itself stays open without a screen. */
        const val GRACE = 5_000L

        /** The same as on the Mac. */
        val LOADING: Duration = 60.seconds
        val READING: Duration = 15.seconds
        val STOPPING: Duration = 30.seconds

        const val ENDED = "session-expired"
        const val NOT_READABLE = "VALIDATION_FAILED"

        /** The machine has just started, or the chat is being cut. */
        val PASSING = setOf("WORKSPACE_STARTING", "CONVERSATION_MUTATING")

        val CloudFailure.isPassing: Boolean get() = reason == CloudFailure.Reason.Unreachable || code in PASSING

        fun AgentNow.isWithout(task: String): Boolean = background != null && background.tasks.none { it.id == task }

        fun JsonObject.printed(): Printed? =
            this["output"].string?.let { Printed(terminalText(it), isCut = this["truncated"].flag == true) }
    }
}
