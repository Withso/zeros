package build.zeros.core

import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.Flow
import java.io.IOException
import java.time.Duration

/** One request, as plain values, so the core decides what is sent and only the `cloud` part knows how. */
public class HttpRequest(
    public val method: String,
    public val url: String,
    public val headers: Map<String, String> = emptyMap(),
    public val body: ByteArray? = null,
    /** How long the answer may take, for a request whose answer is known to take longer than others. */
    public val patience: Duration? = null,
    /** The protocol actually selected on a socket upgrade, before its first message. */
    public val onProtocol: ((String?) -> Unit)? = null,
) {
    override fun toString(): String = "$method request"
}

/** A complete reply of any status. The names in [headers] are lowercase. */
public class HttpResponse(
    public val status: Int,
    public val headers: Map<String, String>,
    public val body: ByteArray,
) {
    public val isSuccess: Boolean get() = status in 200..299

    override fun toString(): String = "reply $status"
}

/** The reply is longer than what a phone can hold at once. */
public class ReplyTooLong : IOException("reply too long")

/** Sends one request without following redirects, keeping cookies or caching. */
public fun interface HttpTransport {
    /** Throws [IOException] when no complete reply arrived. */
    public suspend fun send(request: HttpRequest): HttpResponse
}

/** Opens connections that stay open. A cancelled collector closes them. */
public interface StreamTransport {
    /** The lines of a reply, until the server ends it. Throws [StreamRefused], or [IOException] when it breaks. */
    public fun lines(request: HttpRequest): Flow<String>

    /**
     * The messages of a WebSocket, which also sends everything put into [outgoing]. It has no other end than an
     * exception: [StreamRefused], [SocketClosed] by the server, or [IOException] when it breaks. The [subprotocol] can
     * be several, with commas between them, of which the server takes one.
     */
    public fun messages(
        request: HttpRequest,
        subprotocol: String,
        outgoing: ReceiveChannel<String>,
    ): Flow<String>
}

/** The server answered a request for a connection with an ordinary reply. */
public class StreamRefused(
    public val response: HttpResponse,
) : Exception("$response")

internal fun isServerUpdate(code: String?): Boolean = code == "maintenance" || code == "controlled_migration_pending"

public class SocketClosed(
    public val code: Int,
    reason: String = "",
) : Exception("closed $code") {
    public val restarting: Boolean =
        (code == 1012 && reason == "restarting") || (code == 1013 && reason == "relay_restarting")
}
