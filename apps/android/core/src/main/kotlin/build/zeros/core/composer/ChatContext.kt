package build.zeros.core.composer

import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.text
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

/** How many tokens of a chat its agent has in mind. */
public data class ContextUse(
    val used: Long,
    /** All that the model can have in mind. Null while nobody knows, as for some models of Cursor. */
    val size: Long?,
) {
    /** From 0 to 1. An agent can count a little more than there is room for. */
    val part: Float?
        get() = size?.let { (used.toDouble() / it).coerceIn(0.0, 1.0).toFloat() }
}

/**
 * How full a chat is. Agents say it while they work, and nobody repeats it later, so this listens as long as the
 * session is open, not only while a person looks at it.
 */
public class ChatContext(
    private val link: WorkspaceLink,
    private val chatId: String,
    private val agent: String,
) {
    private val mutableUse = MutableStateFlow<ContextUse?>(null)

    /** The last one heard. Null until then. */
    public val use: StateFlow<ContextUse?> = mutableUse.asStateFlow()

    /** Whether the workspace can make room when a person asks. Shared workspaces refuse it for every agent. */
    public val canCompact: Boolean
        get() = agent in CommandAct.Compact.agents

    /** Listens until it is cancelled. */
    public suspend fun follow() {
        link.frames.collect { frame ->
            if (frame.type == "AGENT_SESSION_UPDATE" && frame.fields.text("chatId") == chatId) note(frame.fields)
        }
    }

    private fun note(fields: JsonObject) {
        val update = (fields["notification"] as? JsonObject)?.get("update") as? JsonObject ?: return
        if (update.text("sessionUpdate") != "usage_update") return
        val before = mutableUse.value
        val size = update.tokens("size")
        // Codex says 0 while it doesn't know, and what is used is no better then.
        if (size == 0L && agent == CODEX) return
        // Either can be missing, and then it is as before.
        val used = update.tokens("used") ?: before?.used ?: return
        mutableUse.value = ContextUse(used, if (size == null) before?.size else size.takeIf { it > 0 })
    }

    private fun JsonObject.tokens(name: String): Long? =
        (get(name) as? JsonPrimitive)
            ?.takeUnless { it.isString }
            ?.doubleOrNull
            ?.takeIf { it >= 0 }
            ?.toLong()
}
