package build.zeros.core.link

import build.zeros.core.CloudFailure
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

public enum class LinkState {
    /** Nobody needs it. */
    Closed,

    /** It is being opened, or came apart and is opened again. */
    Opening,
    Open,

    /** The workspace doesn't run, also after a failure. The link never starts it, and opens when it runs. */
    Asleep,

    /** The server or the workspace turned it down, and asking again wouldn't change that. */
    Refused,
}

/** One message of the workspace, with everything in it as [fields]. */
public data class LinkFrame(
    val type: String,
    val fields: JsonObject,
) {
    /** What an agent reported about its session, and which kind of report it is. */
    internal val update: JsonObject?
        get() = if (type == LinkProtocol.UPDATE) fields.child("notification")?.child("update") else null

    /** Without the content, which is the person's. */
    override fun toString(): String = type

    public companion object {
        /**
         * The workspace couldn't load the session with this "chatId", and "code" says why. The workspace itself sends it
         * as a common error, which doesn't say what it was about.
         */
        public const val NOT_LOADED: String = "AGENT_SESSION_NOT_LOADED"
    }
}

/** The one live connection to a workspace that runs. */
public interface WorkspaceLink {
    public val state: StateFlow<LinkState>

    /**
     * Every message of the workspace that answers nothing asked here. Each new collector first gets what is still true of
     * the ones before it: that the workspace is ready, which sessions were loaded or couldn't be, what their agents can
     * do, and the questions and approvals that are open. "ENGINE_READY" always starts anew: what was open before it and doesn't follow is open no
     * more. The same question can come twice.
     */
    public val frames: Flow<LinkFrame>

    /**
     * Asks and waits for the answer with the same ID, at most [timeout] once the link is open. It returns the result of
     * an operation, and for everything else the whole answer. It is never asked twice: after
     * [CloudFailure.Reason.Unreachable] the workspace may have done it or not. Throws [CloudFailure].
     */
    public suspend fun ask(
        type: String,
        fields: JsonObject = JsonObject(emptyMap()),
        timeout: Duration = 10.seconds,
    ): JsonElement

    /**
     * An interaction can settle before its receipt. Keep the envelope ID of every attempt.
     * If supplied, [currentConnection] is the exact ready frame on which the reply was authorized.
     */
    public suspend fun reply(
        type: String,
        fields: JsonObject,
        currentConnection: LinkFrame?,
        sent: (String) -> Unit,
    ): JsonElement {
        if (currentConnection != null &&
            state.value != LinkState.Open
        ) {
            throw CloudFailure(CloudFailure.Reason.Unreachable)
        }
        return ask(type, fields)
    }

    /**
     * Sends something that has no answer of its own. An error comes in [frames], with the "id" in [fields] as its
     * "requestId". Throws [CloudFailure] if it certainly did not leave.
     */
    public suspend fun send(
        type: String,
        fields: JsonObject,
    )
}

/** Asks for one of the operations of a workspace, such as "file.read". Throws [CloudFailure]. */
public suspend fun WorkspaceLink.request(
    operation: String,
    parameters: JsonObject,
    timeout: Duration = 10.seconds,
): JsonElement {
    val fields = mapOf("op" to JsonPrimitive(operation), "params" to parameters)
    return ask(LinkProtocol.OPERATION, JsonObject(fields), timeout)
}
