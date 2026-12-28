package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement

/** Something an agent may use besides the files, with the tools it brings along. */
public data class ConnectedTool(
    val id: String,
    val name: String,
    val state: State,
    /** How many tools it brings. Null while nobody knows. */
    val count: Int? = null,
    /** Whether the agent may use it in this chat. */
    val isOn: Boolean = true,
    /** Only with a [ToolSwitch], and never for one that is off for the whole repository. */
    val canSwitch: Boolean = false,
    val canSignIn: Boolean = true,
    internal val signInId: String = id,
) {
    public enum class State {
        Connected,

        /** It is a part of Zeros, such as the browser. No workspace of Cloud has one yet. */
        BuiltIn,
        Connecting,

        /** With the first message that needs it. */
        StartsLater,

        /** The person has to sign in there again. */
        SignIn,
        Failed,

        /** The agent never says whether it connected. */
        NotVerified,
        Off,
        OffForRepository,

        /** A state of a newer server. */
        Unknown,
    }
}

/** What the workspace answered. */
internal class ToolsAnswer(
    val tools: List<ConnectedTool>,
    /** An agent that hasn't started yet names none, which doesn't mean that there are none. */
    val isComplete: Boolean,
)

/** Throws [IllegalArgumentException] for an answer that this version can't read. */
internal fun toolsAnswer(answer: JsonElement): ToolsAnswer {
    val inventory = WireJson.decodeFromJsonElement<ToolsInventory>(answer)
    val group = inventory.groups?.firstOrNull { it.kind == "mcp" }
    return ToolsAnswer(
        tools = (group?.entries ?: inventory.entries).orEmpty().mapNotNull { it.tool },
        isComplete = (group?.state ?: inventory.state) == "ready",
    )
}

@Serializable
private class ToolsInventory(
    val state: String?,
    /** All there is from a workspace without [groups]. */
    val entries: List<Entry>?,
    val groups: List<Group>?,
) {
    @Serializable
    class Group(
        val kind: String?,
        val state: String?,
        val entries: List<Entry>?,
    )

    @Serializable
    class Entry(
        val id: String?,
        val name: String?,
        /** The name to show where two have the same one. */
        val label: String?,
        val status: String?,
        val toolCount: Int?,
        val source: String? = null,
    ) {
        val tool: ConnectedTool?
            get() {
                val known = name?.takeIf { it.isNotEmpty() && it != OWN_TOOLS } ?: return null
                val state = stateOf(status)
                return ConnectedTool(
                    id = id ?: known,
                    signInId = extensionId(id ?: known),
                    canSignIn = source != "local" && id?.startsWith("@env/") != true,
                    name = label ?: known.replace(KEY_END, ""),
                    state = state,
                    count = toolCount?.takeIf { it >= 0 },
                    isOn = state != ConnectedTool.State.Off && state != ConnectedTool.State.OffForRepository,
                )
            }
    }
}

private fun stateOf(status: String?): ConnectedTool.State =
    when (status) {
        "connected", "available", "enabled", "loaded" -> ConnectedTool.State.Connected
        "connecting" -> ConnectedTool.State.Connecting
        "deferred" -> ConnectedTool.State.StartsLater
        "needs-auth" -> ConnectedTool.State.SignIn
        "error", "unavailable" -> ConnectedTool.State.Failed
        "unverified" -> ConnectedTool.State.NotVerified
        "disabled" -> ConnectedTool.State.Off
        "excluded" -> ConnectedTool.State.OffForRepository
        else -> ConnectedTool.State.Unknown
    }

/** The tools with which an agent tells Zeros something. Codex lists them, and the workspace leaves them out for others. */
private const val OWN_TOOLS = "zeros_workspace"

/** Codex says the key of a server, which is its name and its ID. */
private val KEY_END = Regex("_[0-9a-f]{32}$")

// The worker names a configured server by its key, ending in the extension ID without hyphens.
private fun extensionId(key: String): String {
    val id = KEY_END.find(key)?.value?.drop(1) ?: return key
    return "${id.take(8)}-${id.substring(8, 12)}-${id.substring(12, 16)}-${id.substring(16, 20)}-${id.drop(20)}"
}
