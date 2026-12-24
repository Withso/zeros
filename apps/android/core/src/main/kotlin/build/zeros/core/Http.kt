package build.zeros.core

import java.io.IOException

/** One request, as plain values, so the core decides what is sent and only the `cloud` part knows how. */
public class HttpRequest(
    public val method: String,
    public val url: String,
    public val headers: Map<String, String> = emptyMap(),
    public val body: ByteArray? = null,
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

/** Sends one request without following redirects, keeping cookies or caching. */
public fun interface HttpTransport {
    /** Throws [IOException] when no complete reply arrived. */
    public suspend fun send(request: HttpRequest): HttpResponse
}
