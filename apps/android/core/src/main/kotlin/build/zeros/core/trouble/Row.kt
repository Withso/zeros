package build.zeros.core.trouble

import build.zeros.core.ServerValue
import build.zeros.core.ServerValueSerializer
import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.serializer
import java.time.Instant

/** One message of a transcript. Each field is read on its own, so a broken one never hides the others. */
internal class Row(
    val message: Message,
) {
    /** Null for a payload that can't be read. Most rows are never asked, so only those that are get parsed. */
    val fields: JsonObject? by lazy(LazyThreadSafetyMode.NONE) {
        try {
            WireJson.parseToJsonElement(message.payload) as? JsonObject
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    val at: Instant get() = Instant.ofEpochMilli(message.createdAt)

    /** Not a record for the logs, and not from a helper agent. */
    private val isPlain: Boolean
        get() = fields?.let { it.text("display") != "quiet" && it.text("parentToolId").isNullOrEmpty() } == true

    /** Whether it has no place of its own among the rows of the turn. */
    val isAside: Boolean get() = fields != null && !isPlain

    val isPersons: Boolean
        // Most texts are the agent's, and this spares parsing them.
        get() = message.kind == "text" && "\"user\"" in message.payload && fields?.text("role") == "user"

    /** A message sent into a running turn belongs to that turn. */
    val beginsTurn: Boolean get() = isPersons && fields?.text("steeredTurnId") == null

    /** A provider can write rows of an earlier turn after the next message. */
    fun isOf(turnId: String): Boolean = fields?.text("turnId").let { it == null || it == turnId }

    /** Anything the agent says or does. */
    val isOutput: Boolean
        get() =
            when (message.kind) {
                "text" -> isPlain && !isPersons && fields?.flag("resumeBoundary") != true
                "tool", "thinking" -> isPlain
                else -> false
            }

    /** Shows that the model went on, which bookkeeping and results that come late don't. */
    val isWork: Boolean
        get() {
            val fields = fields?.takeIf { isOutput } ?: return false
            return when (message.kind) {
                "text" -> {
                    val isNotice =
                        listOf("retracted", "wakeupNotice", "modelFallback").any { fields.has(it) } ||
                            (fields.text("messageId") ?: message.id).startsWith("claude-feedback-")
                    val isSaid = !fields.text("text").isNullOrBlank() || fields.flag("redacted") == true
                    fields.text("role").let { it == "agent" || it == "thought" } && isSaid && !isNotice
                }

                "tool" -> {
                    val isRunning = fields.text("status").let { it == "pending" || it == "in_progress" }
                    (isRunning || fields.has("rawInput")) && fields.text("toolKind") !in BOOKKEEPING
                }

                else -> {
                    false
                }
            }
        }

    private companion object {
        val BOOKKEEPING =
            setOf("model_switch", "mode_switch", "background_task", "compaction", "budget_stop", "harness_switch")
    }
}

internal fun JsonObject.has(name: String): Boolean = this[name].let { it != null && it != JsonNull }

internal fun JsonObject.part(name: String): JsonObject? = this[name] as? JsonObject

internal fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun JsonObject.flag(name: String): Boolean? =
    (this[name] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

/** A time in milliseconds. */
internal fun JsonObject.time(name: String): Instant? =
    (this[name] as? JsonPrimitive)
        ?.takeUnless { it.isString }
        ?.longOrNull
        ?.takeIf { it > 0 }
        ?.let(Instant::ofEpochMilli)

internal inline fun <reified T : Any> JsonObject.value(name: String): ServerValue<T>? =
    text(name)?.let { WireJson.decodeFromJsonElement(ServerValueSerializer(serializer<T>()), JsonPrimitive(it)) }
