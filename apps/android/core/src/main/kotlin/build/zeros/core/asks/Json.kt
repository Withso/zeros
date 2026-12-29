package build.zeros.core.asks

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

// An agent waits for these, so one field that isn't what it should be never makes the rest unreadable.

internal val NOTHING: JsonObject = JsonObject(emptyMap())

internal fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.content

/** As [text], but null for one without any words. */
internal fun JsonObject.words(name: String): String? = text(name)?.takeIf { it.isNotBlank() }

internal fun JsonObject.flag(name: String): Boolean? =
    (this[name] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

internal fun JsonObject.number(name: String): Long? =
    (this[name] as? JsonPrimitive)?.takeUnless { it.isString }?.let { it.longOrNull ?: it.doubleOrNull?.toLong() }

internal fun JsonObject.child(name: String): JsonObject? = this[name] as? JsonObject

internal fun JsonObject.children(name: String): List<JsonObject> =
    (this[name] as? JsonArray)?.filterIsInstance<JsonObject>().orEmpty()

internal fun JsonObject.texts(name: String): List<String> =
    (this[name] as? JsonArray)
        ?.mapNotNull { value -> (value as? JsonPrimitive)?.takeIf { it.isString }?.content }
        .orEmpty()
