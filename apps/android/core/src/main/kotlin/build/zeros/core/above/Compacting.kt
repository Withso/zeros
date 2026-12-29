package build.zeros.core.above

import build.zeros.core.CloudFailure
import build.zeros.core.chat.Chat
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.text
import build.zeros.core.trouble.Compaction
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/**
 * The agent reports the outcome in its session. A timeout leaves the outcome unknown.
 */
internal suspend fun compact(
    chat: Chat,
    link: WorkspaceLink,
    agentId: String,
    id: String,
): Compaction.State? =
    coroutineScope {
        // The person may leave the screen.
        launch { chat.stayCurrent() }
        try {
            val run = link.ask(LinkProtocol.LOAD, session(chat, agentId), LOADING) as? JsonObject
            if (run?.get("canCompact") == JsonPrimitive(false)) return@coroutineScope Compaction.State.Failed
            val executionId = run?.text("executionId") ?: return@coroutineScope null
            val before = chat.compactions.map { it.id }.toSet()
            val state = MutableStateFlow<Compaction.State?>(null)
            launch(start = CoroutineStart.UNDISPATCHED) {
                link.frames.first { it.type == LinkProtocol.AGENT_FAILED && it.fields.text("requestId") == id }
                state.value = Compaction.State.Failed
            }
            launch {
                chat.state
                    .mapNotNull { chat.compactions.lastOrNull { it.id !in before }?.state }
                    .collect { state.value = it }
            }
            link.send(
                "AGENT_COMPACT",
                JsonObject(
                    mapOf("id" to id, "agentId" to agentId, "sessionId" to executionId, "executionId" to executionId)
                        .mapValues { JsonPrimitive(it.value) },
                ),
            )
            withTimeoutOrNull(STARTING) { state.first { it != null } } ?: return@coroutineScope null
            withTimeoutOrNull(WORKING) { state.first { it != Compaction.State.Running } }
        } catch (_: CloudFailure) {
            null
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
