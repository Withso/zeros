package build.zeros.android.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.net.URI
import java.net.URLDecoder
import java.util.UUID

/** What the app asked, as the server sees it. */
internal class SampleRequest(
    request: HttpRequest,
) {
    private val address = URI(request.url)
    val method = request.method
    val host: String = address.host
    val path: String = address.path
    val headers = request.headers
    val query: Map<String, String> =
        address.rawQuery.orEmpty().split('&').associate {
            it.substringBefore('=') to URLDecoder.decode(it.substringAfter('=', ""), "UTF-8")
        }

    /** Empty where the app sent nothing. */
    val body: JsonObject =
        request.body?.let { WireJson.parseToJsonElement(it.decodeToString()).jsonObject } ?: JsonObject(emptyMap())

    /** Those in the path, in their order. */
    val ids: List<String> = ID.findAll(path).map { it.value }.toList()

    /** The method and the path, with `{id}` for each ID. */
    val route = "$method ${ID.replace(path, "{id}")}"

    override fun toString() = "$method $path"

    private companion object {
        val ID = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
    }
}

/** Turns down what the app asked, over HTTP and on the socket of a workspace, where [status] doesn't count. */
internal class SampleRefusal(
    private val status: Int,
    val code: String,
    override val message: String = code,
    private val fields: JsonObject = JsonObject(emptyMap()),
) : Exception(message) {
    constructor(status: Int, code: String, message: String, agent: String) : this(
        status,
        code,
        message,
        buildJsonObject {
            put("agent", agent)
            put("loginRequiredFrom", "self")
        },
    )

    fun reply() =
        reply(
            status,
            buildJsonObject {
                if (code == "maintenance") {
                    put("error", code)
                    put("message", message)
                } else {
                    putJsonObject("error") {
                        put("code", code)
                        put("message", message)
                        fields.forEach { (key, value) -> put(key, value) }
                    }
                }
            },
        )
}

/** A stream or socket that the app has open, from the side of the server. */
internal class SampleStream(
    val request: SampleRequest,
) {
    val lines = Channel<String>(Channel.UNLIMITED)

    /** The workspaces whose news go here. */
    val followed = mutableSetOf<String>()

    fun send(vararg lines: String) = lines.forEach { this.lines.trySend(it) }

    fun end(cause: Exception) {
        lines.close(cause)
    }

    /** Sends a frame as a workspace does. With [to], it is the answer to that frame. */
    fun tell(
        type: String,
        to: JsonObject? = null,
        fields: JsonObjectBuilder.() -> Unit,
    ) = tell(
        buildJsonObject {
            put("type", type)
            to?.let { put("requestId", it.getValue("id")) }
            fields()
        },
    )

    fun tell(frame: JsonObject) {
        val envelope =
            mapOf(
                "id" to JsonPrimitive("${UUID.randomUUID()}"),
                "source" to JsonPrimitive("engine"),
                "timestamp" to JsonPrimitive(System.currentTimeMillis()),
            )
        send("${JsonObject(frame + envelope)}")
    }
}

internal fun JsonObject.text(name: String): String? = (get(name) as? JsonPrimitive)?.contentOrNull

internal fun reply(
    status: Int,
    body: JsonObject,
) = HttpResponse(status, mapOf("content-type" to "application/json"), "$body".encodeToByteArray())
