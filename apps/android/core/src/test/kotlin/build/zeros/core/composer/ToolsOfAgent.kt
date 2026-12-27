package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.time.Duration

/** Answers as a workspace whose agent runs as long as it has a [session]. */
internal class ToolsOfAgent : WorkspaceLink {
    override val state = MutableStateFlow(LinkState.Open)
    override val frames: Flow<LinkFrame> = emptyFlow()

    val asked = mutableListOf<String>()
    var session: String? = "session-1"
    var unknown = emptySet<String>()
    var failure: CloudFailure? = null
    var answers = CompletableDeferred(Unit)
    var answer =
        """
        {"state":"ready","entries":[
          {"id":"linear","name":"Linear","status":"connected","toolCount":12},
          {"id":"figma","name":"Figma","status":"needs-auth"}
        ]}
        """

    override suspend fun send(
        type: String,
        fields: JsonObject,
    ): Unit = throw AssertionError("Everything has an answer")

    override suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
    ): JsonElement {
        failure?.let { throw it }
        val current = session ?: refuse("session-expired")
        if (type == "AGENT_LOAD_SESSION") {
            asked += "${fields.text("agentId")} ${fields.text("chatId")} ${fields.text("adoptOnly")}"
            return buildJsonObject { put("sessionId", current) }
        }
        val operation = fields.text("op").removePrefix("tools.session.")
        if (operation in unknown) refuse("CLOUD_V2_UNSUPPORTED")
        val parameters = fields.getValue("params").jsonObject
        asked += "$operation ${parameters.values.joinToString(" ") { it.jsonPrimitive.content }}"
        if (parameters.text("sessionId") != current) refuse("session-expired")
        val now = answer
        answers.await()
        return WireJson.parseToJsonElement(now)
    }

    private fun refuse(code: String): Nothing = throw CloudFailure(CloudFailure.Reason.Refused, code = code)

    private fun JsonObject.text(name: String) = getValue(name).jsonPrimitive.content
}
