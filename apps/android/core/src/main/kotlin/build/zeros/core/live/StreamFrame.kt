package build.zeros.core.live

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What the agent of one session is doing. */
@Serializable
public enum class LiveState {
    @SerialName("idle")
    Idle,

    @SerialName("queued")
    Queued,

    @SerialName("working")
    Working,

    /** It asked something and goes on only with an answer. */
    @SerialName("waiting")
    Waiting,

    @SerialName("stopping")
    Stopping,

    @SerialName("failed")
    Failed,
}

/** `account-stream-v1`: one WebSocket for each device that says what changed, never the content itself. */
internal object AccountStream {
    const val FEATURE = "account-stream-v1"
    const val PATH = "/v2/cloud/account-stream"
    const val PROTOCOL = "zeros.cloud.v2.account-stream.v1"
    const val LIVE = "live-v1"
    const val RENEW = "renew-v1"
    const val REAUTHENTICATE = "reauth-v1"

    /** The server's limits, for one request and for one socket. */
    const val MAX_IDS = 256
    const val MAX_WORKSPACES = 512
}

/** The frames of the server that this version uses. */
internal sealed interface StreamFrame {
    @Serializable
    class Ready(
        val state: String,
        val features: List<String>?,
    ) : StreamFrame

    @Serializable
    class State(
        val state: String,
    ) : StreamFrame

    /** One page of an answer. */
    @Serializable
    class Subscribed(
        val id: String,
        val workspaces: List<Answer>,
        val refused: List<String>,
        val more: Boolean,
    ) : StreamFrame

    @Serializable
    class Answer(
        val workspaceId: String,
        /** Without it this account can't read the sessions. */
        val history: Boolean,
        /** Without it the answer says nothing about live states. */
        val receipts: Boolean,
        /** Null when there are more than the answer can name. */
        val chats: List<Chat>?,
    )

    @Serializable
    class Chat(
        val chatId: String,
        /** How far its history is. */
        val revision: Long,
        /** Absent for a session that is idle. */
        val live: Turn?,
    )

    @Serializable
    class Turn(
        val revision: Long,
        val state: ServerValue<LiveState>,
    )

    /** Access to the workspace ended. */
    @Serializable
    class Removed(
        val workspaceId: String,
    ) : StreamFrame

    /** The history of a session got as far as [revision]. */
    @Serializable
    class Messages(
        val workspaceId: String,
        val chatId: String,
        val revision: Long,
    ) : StreamFrame

    @Serializable
    class Live(
        val workspaceId: String,
        val chatId: String,
        val revision: Long,
        val state: ServerValue<LiveState>,
    ) : StreamFrame

    /** The token ends soon. */
    data object Expiring : StreamFrame

    /** Servers add frames that older apps are expected to skip. */
    data object Unknown : StreamFrame

    companion object {
        /** Throws [IllegalArgumentException] for a known frame that isn't what it should be. */
        fun parse(text: String): StreamFrame {
            val frame = WireJson.parseToJsonElement(text) as? JsonObject
            val serializer =
                when ((frame?.get("type") as? JsonPrimitive)?.content) {
                    "ready" -> Ready.serializer()
                    "state" -> State.serializer()
                    "subscribed" -> Subscribed.serializer()
                    "removed" -> Removed.serializer()
                    "messages" -> Messages.serializer()
                    "live" -> Live.serializer()
                    "expiring" -> return Expiring
                    null -> throw IllegalArgumentException("frame without a type")
                    else -> return Unknown
                }
            return WireJson.decodeFromJsonElement(serializer, frame)
        }
    }
}
