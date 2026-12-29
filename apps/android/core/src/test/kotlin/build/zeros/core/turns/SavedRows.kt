package build.zeros.core.turns

import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.test.assertIs
import kotlin.test.assertNotNull

/** Rows as the engine writes them (`agent-messages.ts` in the shared protocol). Only what a test is about is in it. */
internal object SavedRows {
    const val START = 1_790_000_000_000L

    fun message(
        payload: String,
        id: String = "row-1",
        kind: String =
            WireJson
                .parseToJsonElement(payload)
                .jsonObject["kind"]
                .string
                .orEmpty(),
        createdAt: Long = START,
    ) = Message(index = 0, id = id, kind = kind, payload = payload, createdAt = createdAt)

    /** [fields] is JSON and wins over the usual values. */
    fun call(
        kind: String?,
        title: String,
        fields: String = "{}",
        status: String = "completed",
        callId: String = "call-1",
    ): Entry.Call {
        val payload =
            buildJsonObject {
                put("id", "tool-$callId")
                put("kind", "tool")
                put("toolCallId", callId)
                put("title", title)
                if (kind != null) put("toolKind", kind)
                put("status", status)
                put("createdAt", START)
                put("updatedAt", START + 9_000)
                if (status == "completed" || status == "failed") put("settledAt", START + 9_000)
                WireJson.parseToJsonElement(fields).jsonObject.forEach { (key, value) -> put(key, value) }
            }
        return assertIs<Entry.Call>(entryOf(message(payload.toString(), id = "tool-$callId")))
    }

    fun step(
        kind: String?,
        title: String,
        fields: String = "{}",
        status: String = "completed",
        isTurnRunning: Boolean = true,
    ): Step = assertNotNull(call(kind, title, fields, status).toStep(isTurnRunning))

    fun json(text: String): JsonObject = WireJson.parseToJsonElement(text).jsonObject
}
