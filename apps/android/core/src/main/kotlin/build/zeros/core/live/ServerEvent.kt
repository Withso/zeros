package build.zeros.core.live

import build.zeros.core.WireJson
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/** One event of a `text/event-stream` reply. */
internal class ServerEvent(
    val name: String,
    val id: Long?,
    private val data: String,
) {
    private val json: JsonObject? by lazy {
        try {
            WireJson.parseToJsonElement(data) as? JsonObject
        } catch (_: SerializationException) {
            null
        }
    }

    fun text(name: String): String? = json?.get(name).text

    fun offers(feature: String): Boolean =
        (json?.get("features") as? List<*>).orEmpty().contains(JsonPrimitive(feature))

    private val payload: JsonObject? get() = json?.get("payload") as? JsonObject

    /** The organization itself changed, such as its name, and not something in it. */
    val isAboutOrganization: Boolean get() = name == "organization.data_changed" && payload?.get("resource") == null

    /** The workspace that changed for everyone in its organization, with the kind of change. */
    val workspaceChange: Pair<String, String?>?
        get() {
            val payload = payload
            if (payload?.get("resource").text != "cloud_workspace") return null
            // Only what its Git branch shows elsewhere changed, not the workspace.
            if ((payload?.get("detail") as? JsonPrimitive)?.booleanOrNull == false) return null
            return payload?.get("workspaceId").text?.let { it to payload?.get("change").text }
        }

    private val JsonElement?.text: String? get() = (this as? JsonPrimitive)?.contentOrNull
}

internal fun Flow<String>.serverEvents(): Flow<ServerEvent> =
    flow {
        var name = ""
        var id: Long? = null
        val data = mutableListOf<String>()
        collect { line ->
            if (line.isEmpty()) {
                if (name.isNotEmpty()) emit(ServerEvent(name, id, data.joinToString("\n")))
                name = ""
                id = null
                data.clear()
            }
            val value = line.substringAfter(':', "").removePrefix(" ")
            when (line.substringBefore(':')) {
                "event" -> name = value
                "id" -> id = value.toLongOrNull()
                "data" -> data += value
            }
        }
    }
