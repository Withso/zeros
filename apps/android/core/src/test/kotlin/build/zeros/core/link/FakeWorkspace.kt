package build.zeros.core.link

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.auth.exception
import build.zeros.core.live.FakeStreams
import kotlinx.serialization.json.JsonObject
import java.time.Instant

/** The server's side of one workspace: the tickets it gives, and what its machine says on each connection. */
internal class FakeWorkspace {
    val streams = FakeStreams()
    val asked = mutableListOf<HttpRequest>()

    /** The status and the code that it answers instead of giving a ticket. */
    var refusal: Pair<Int, String>? = null

    /** What it answers instead of a ticket that is right. */
    var reply: String? = null

    /** Runs before an answer leaves. */
    var pause: suspend () -> Unit = {}

    val socket get() = streams.sockets.last()

    suspend fun send(request: HttpRequest): HttpResponse {
        asked += request
        pause()
        refusal?.let { (status, code) ->
            throw HttpResponse(status, emptyMap(), """{"error":{"code":"$code"}}""".encodeToByteArray())
                .exception(Instant.EPOCH)
        }
        return HttpResponse(200, emptyMap(), (reply ?: ticket("secret-${asked.size}")).encodeToByteArray())
    }

    fun ready(instance: String = "one") = socket.send("""{"type":"ENGINE_READY","instanceId":"$instance"}""")

    /** Answers [request] with [fields] of its own. */
    fun answer(
        request: JsonObject,
        type: String,
        fields: String,
    ) = socket.send("""{"type":"$type","source":"engine","requestId":"${request.text("id")}",$fields}""")

    fun result(
        request: JsonObject,
        result: String,
    ) = answer(request, "WORKSPACE_RESPONSE", """"result":$result""")

    companion object {
        const val URL = "wss://bridge.example.com/v2/cloud/workspaces/one/bridge"

        fun ticket(
            token: String,
            url: String = URL,
        ) = """{"url":"$url","protocols":["zeros.cloud.v2","ticket.$token"],"expiresAt":"2026-01-01T00:01:00.000Z"}"""
    }
}
