package build.zeros.core.above

import build.zeros.core.CloudFailure
import build.zeros.core.chat.Chat
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.text
import build.zeros.core.trouble.Compaction
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/**
 * Has the agent make room in its session, which the session itself then shows. True when it did. The workspace has to
 * run, and has to know the last run of the agent.
 */
internal suspend fun compact(
    chat: Chat,
    link: WorkspaceLink,
    agentId: String,
    id: String,
): Boolean =
    coroutineScope {
        // The person may leave the screen.
        launch { chat.stayCurrent() }
        try {
            val run = link.ask(LinkProtocol.LOAD, session(chat, agentId), LOADING) as? JsonObject
            val executionId = run?.text("executionId") ?: return@coroutineScope false
            val before = chat.compactions.map { it.id }.toSet()
            val refusals =
                link.frames
                    .filter { it.type == LinkProtocol.AGENT_FAILED && it.fields.text("requestId") == id }
                    .map { Compaction.State.Failed }
            val rows = chat.state.mapNotNull { chat.compactions.lastOrNull { it.id !in before }?.state }
            val state = merge(refusals, rows).stateIn(this, SharingStarted.Eagerly, null)
            link.send(
                "AGENT_COMPACT",
                JsonObject(
                    mapOf("id" to id, "agentId" to agentId, "sessionId" to executionId, "executionId" to executionId)
                        .mapValues { JsonPrimitive(it.value) },
                ),
            )
            withTimeoutOrNull(STARTING) { state.first { it != null } } ?: return@coroutineScope false
            withTimeoutOrNull(WORKING) { state.first { it != Compaction.State.Running } } == Compaction.State.Done
        } catch (_: CloudFailure) {
            false
        } finally {
            coroutineContext.cancelChildren()
        }
    }

private val Chat.compactions: List<Compaction>
    get() =
        state.value.transcript
            ?.messages
            .orEmpty()
            .mapNotNull(Compaction::of)

private fun session(
    chat: Chat,
    agentId: String,
) = JsonObject(
    mapOf(
        "agentId" to JsonPrimitive(agentId),
        "chatId" to JsonPrimitive(chat.address.chatId),
        "adoptOnly" to JsonPrimitive(true),
    ),
)

/** As long as the Mac waits for each. */
private val LOADING: Duration = 30.seconds
private val STARTING: Duration = 60.seconds
private val WORKING: Duration = 10.minutes
