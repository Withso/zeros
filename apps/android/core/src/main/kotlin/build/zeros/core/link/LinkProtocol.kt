package build.zeros.core.link

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** What the app and a workspace say to each other. */
internal object LinkProtocol {
    const val VERSION = 22
    const val NAME = "zeros.cloud.v2"

    /** Without it, a message from the app could start a workspace that stopped. */
    const val NO_WAKING = "zeros.cloud.v2.explicit-wake"

    const val READY = "ENGINE_READY"
    const val CONNECTED = "CONNECTED"
    const val REJECTED = "CONNECTION_REJECTED"

    const val OPERATION = "WORKSPACE_REQUEST"
    const val RESULT = "WORKSPACE_RESPONSE"
    const val WINDOW = "messages.window"
    const val CHANGES = "messages.changes"
    const val OPERATION_FAILED = "WORKSPACE_ERROR"
    const val AGENT_FAILED = "AGENT_ERROR"

    const val LOAD = "AGENT_LOAD_SESSION"
    const val LOADED = "AGENT_SESSION_LOADED"
    val asks = setOf("AGENT_QUESTION_REQUEST", "AGENT_PERMISSION_REQUEST")
    val settled = setOf("AGENT_QUESTION_SETTLED", "AGENT_PERMISSION_SETTLED")

    const val UPDATE = "AGENT_SESSION_UPDATE"

    /** The workspace's machine is stopped, or was put away. */
    const val NOT_RUNNING = "cloud_workspace_not_running"

    /** Its machine failed, or is being removed. */
    const val UNAVAILABLE = "workspace_unavailable"

    /** In bytes. The server closes a connection that sends more at once. */
    const val LARGEST_FRAME = 4 * 1024 * 1024
}

internal fun JsonObject.child(name: String): JsonObject? = get(name) as? JsonObject

internal fun JsonObject.text(name: String): String? = (get(name) as? JsonPrimitive)?.contentOrNull
